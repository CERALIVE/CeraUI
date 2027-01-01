<!--
  EncoderDialog.svelte — focused video-encoder configuration dialog.

  Pure encoding (no source selection): the dialog exposes the output format,
  bitrate / resolution / framerate selectors directly. There is no
  mode-preset catalog — every control is capability-gated on its own. The active
  source is chosen in the Source section and shown here as a READ-ONLY context
  line (name + kind); this dialog never writes `source`/`pipeline`.

  Capability discipline
  ---------------------
  • Native Resolution / Framerate come from `offeredAxes` (platform ∩ active source ∩
    that source's Tier-2 device modes). Framerate is gated PER selected resolution,
    so a rate the device can't drive at that resolution renders
    disabled-with-reason. Every rung outside the offered set renders DISABLED with a
    reason tooltip — never hidden. With no active source (config lacking `source`/`pipeline`, e.g.
    a federated mount) the axes degrade to the platform-coarse offering. Only
    a confirmed live re-encode can offer separate program output settings.
  • All numeric bounds come from `streamingConstraints` / `bitrateBoundsFromCaps`
    (ValidationAdapter) — no inline literals.
  • The output format is the engine's default (`encoder.default_codec`) unless the
    operator opts into choosing one of the codecs `intersectCaps` offers. The
    "Adapt bitrate to the network" switch stands for the balancer, and one line
    (`resolveRoute`) says what the device will do with the picture. A save writes
    `video_codec` / `balancer` only when the operator changed them; a saved
    `video_passthrough` is shown as a notice whose reset is its own save.

  Behaviour
  ---------
  • Errors render INLINE (aria-invalid + message below the field) — never toasts.
  • `normalizeValue` (StreamingUtils) clamps/steps the bitrate before commit.
  • On save the live bitrate is applied via `updateMaxBitrate` (no-op unless
    streaming); `onSave` sends the changed settings to the caller to persist.
    A live picture-shape Apply leaves its bitrate to the caller, which sends it
    only once the device accepts the change.
  • The compact `PreviewCanvas` stays mounted (#72) — it owns its own socket and
    tears down on dialog close.
  • RTL-safe (logical spacing), reduced-motion inherits AppDialog suppression, and
    the breakpoint switches Dialog ⇄ Sheet.
-->
<script module lang="ts">
import type {
	Framerate,
	PictureShape,
	Resolution,
	StreamingSetConfigInput,
	VideoCodec,
	VideoPassthrough,
} from '@ceraui/rpc/schemas';

import type { BalancerAlgorithm } from '$lib/streaming/outputFormat';

export type FailoverRatePolicy = NonNullable<StreamingSetConfigInput['failover_rate_policy']>;

// The engine opens the saved camera orientation (cerastream 0.36.0). Local for the
// same reason as the tokens below.
const SOURCE_ORIENTATION_FEATURE = 'source-orientation';
// The `get-capabilities.features` token (cerastream `ENGINE_FEATURES`) gating
// the backup-camera policy selector. Kept local so the federated bundle stays
// self-contained: importing the live-cockpit helper here would fold it into the
// dialog's shared chunk.
const FAILOVER_RATE_POLICY_FEATURE = 'failover-rate-policy';
// The engine takes `picture_shape` (cerastream 0.35.0). Local for the same reason.
const PICTURE_SHAPE_FEATURE = 'picture-shape';

export interface EncoderConfig {
	// Legacy field: the encoder dialog is pure encoding and no longer selects or
	// emits a source — the active input is owned by the Source section and echoed
	// on the device config. The dialog never sets it.
	source?: string;
	resolution: Resolution | undefined;
	framerate: Framerate | undefined;
	bitrate: number | undefined;
	bitrateOverlay: boolean | undefined;
	// Egress video codec. On the way IN it seeds the dialog (a hosted mount has no
	// saved config of its own). On the way OUT it is present only when the operator
	// changed it: `h264`/`h265` = an explicit choice, `null` = back to the engine's
	// automatic format (clears `video_codec`), `undefined` = untouched.
	codec?: VideoCodec | null;
	// The bitrate balancer, same in/out rule: OUT only when the operator flipped
	// the adaptive switch (`adaptive` or `fixed`); a saved `aimd` is never rewritten.
	balancer?: BalancerAlgorithm;
	// The saved same-codec passthrough policy, same in/out rule: OUT only when the
	// operator flipped the camera-stream switch (`on`, or back off). The legacy
	// notice's reset is a separate save.
	passthrough?: VideoPassthrough;
	// What the engine does when a backup camera cannot deliver the stream's rate
	// or size (`retime` repeats frames, `adapt` follows the camera). Present on
	// the draft ONLY when the engine advertised the feature and the dialog
	// offered the choice; absent otherwise so no policy is written blind.
	failoverRatePolicy?: FailoverRatePolicy;
	// The program's shape. OUT only when the engine advertises the feature and the
	// operator picked another one; IN it seeds a hosted mount.
	pictureShape?: PictureShape;
	// The operator's EXPLICIT apply-now choice for a restart-requiring edit made
	// mid-stream. Absent/false is the unchanged "apply on next start" default —
	// a mid-broadcast restart is never implied by the save alone.
	applyNow?: boolean;
	// Temporary output belongs to the stream that seeded the dialog.
	temporaryOutputFor?: string;
}
</script>

<script lang="ts">
import { m, resolveMessageKey } from '@ceraui/i18n/svelte';
import { effectivePictureShape, intersectCaps, orientedOutputCaps, orientedOutputSupport } from '@ceraui/rpc';
import {
	type ActiveEncode,
	BITRATE_DEFAULT_MIN,
	type CapabilitiesMessage,
	type ConfigMessage,
	type DeviceKind,
	type StreamSource,
	toEngineResolution,
} from '@ceraui/rpc/schemas';
import {
	ArrowRightLeft,
	Binary,
	Cable,
	Columns3,
	Cpu,
	Proportions,
	Radio,
	RectangleHorizontal,
	RectangleVertical,
	Usb,
	Video,
	Zap,
} from '@lucide/svelte';

import AppliesNextStart from '$lib/components/custom/AppliesNextStart.svelte';
import InfoPopover from '$lib/components/custom/InfoPopover.svelte';
import LabeledSlider from '$lib/components/custom/LabeledSlider.svelte';
import LabeledSwitch from '$lib/components/custom/LabeledSwitch.svelte';
import AppDialog from '$lib/components/dialogs/AppDialog.svelte';
import PreviewCanvas from '$lib/components/preview/PreviewCanvas.svelte';
import { normalizeValue, updateMaxBitrate } from '$lib/components/streaming/StreamingUtils';
import {
	axisCeiling,
	bitrateBoundsFromCaps,
	clampBitrateToBounds,
	type FramerateOption,
	framerateOptionsForResolution,
	offeredAxes,
	platformCapsForHardware,
	resolutionOptions,
	STREAMING_MODE,
	seededAxisSelection,
} from '$lib/components/streaming/ValidationAdapter';
import { Button } from '$lib/components/ui/button';
import { Input } from '$lib/components/ui/input';
import { Label } from '$lib/components/ui/label';
import * as Select from '$lib/components/ui/select';
import { Switch } from '$lib/components/ui/switch';
import {
	getFramerateLabel,
	getHardwareLabel,
	getResolutionLabel,
	getSourceLabel,
	sourceLabel,
} from '$lib/helpers/PipelineHelper';
import {
	getCapabilities,
	getConfig,
	getIsStreaming,
	getSources,
} from '$lib/rpc/subscriptions.svelte';
import { appliesOnNextStart, restartChoiceRequired } from '$lib/streaming/appliesNextStart';
import {
	captureModeOptions,
	governingInputMode,
	inputModeLabelKey,
} from '$lib/streaming/capture-modes';
import { findChosenSource, isNewPick } from '$lib/streaming/effective-source';
import { bitrateAwaitsShapeApply } from '$lib/streaming/encoderConfig';
import { isNativeProgramEdit, type LiveProgramOutput } from '$lib/streaming/liveProgramOutput';
import {
	automaticCodec,
	cameraStreamOffered,
	codecLabel,
	expectedOutputCodec,
	manualCodecs,
	orientationNeedsEncode,
	type RouteOutcome,
	resolveRoute,
	routeCopy,
	routeReasonKey,
} from '$lib/streaming/outputFormat';
import {
	probedCapsFromSources,
	uvcH265SourcesFromSources,
} from '$lib/streaming/sources-view-model';

interface Props {
	open?: boolean;
	/** Initial settings from a federated host without a device config subscription. */
	config?: EncoderConfig;
	/**
	 * Commit handler — receives the assembled encoder draft when Save is pressed,
	 * so LiveView can persist it via `rpc.streaming.setConfig` (Task 14). Mirrors
	 * the Audio/Server dialog persistence pattern.
	 */
	onSave?: (config: EncoderConfig) => void;
	/**
	 * Host-supplied capability snapshot for a federated mount, where
	 * `initSubscriptions()` never runs and `getCapabilities()` is permanently
	 * undefined. Additive-optional: a device mount leaves it unset.
	 */
	capabilities?: CapabilitiesMessage;
	/**
	 * Host-supplied saved layout for a federated mount, which has no device config
	 * subscription. Additive-optional: a device mount leaves it unset.
	 */
	composition?: StreamingSetConfigInput['composition'];
	/** The engine's realized encode while live; the route line reads it. */
	activeEncode?: ActiveEncode | null;
	liveProgram?: (LiveProgramOutput & { session: number; sessionId: string }) | undefined;
	/** Why Save waits: this browser's live change is still running. */
	lockReason?: string | undefined;
	returnFocus?: () => HTMLElement | null;
	/**
	 * Saves `video_passthrough: 'auto'` on its own and resolves whether the device
	 * took it. Without it the saved-passthrough notice has no reset button.
	 */
	onResetPassthrough?: () => Promise<boolean>;
}

let {
	open = $bindable(false),
	config,
	onSave,
	capabilities: capabilitiesOverride,
	composition: compositionOverride,
	activeEncode = null,
	liveProgram,
	lockReason,
	returnFocus,
	onResetPassthrough,
}: Props = $props();

const BITRATE_STEP = 50;

// ── Live data from the non-deprecated subscriptions surface ────────────────────
const sourcesMessage = $derived(getSources());
	const hardware = $derived(sourcesMessage?.hardware);
	const isStreaming = $derived(getIsStreaming());
	const savedConfig = $derived(getConfig());

// ── Capability contract: per-board bitrate window, codec offers, UVC H.265 ─────
const capabilities = $derived(capabilitiesOverride ?? getCapabilities());
// FAIL-CLOSED: `features` is absent on every fallback rung of the capability
// ladder, and none of those is a claim the engine honours a failover policy.
const failoverPolicyOffered = $derived(
	capabilities?.features?.includes(FAILOVER_RATE_POLICY_FEATURE) === true,
);
const cameraOffered = $derived(cameraStreamOffered(capabilities));
// FAIL-CLOSED like the policy above: no token, no control, nothing saved blind.
const pictureShapeOffered = $derived(
	capabilities?.features?.includes(PICTURE_SHAPE_FEATURE) === true,
);
// Two cameras need widescreen: the engine refuses any other shape beside them.
const twoCameras = $derived(
	(compositionOverride === undefined ? savedConfig?.composition : compositionOverride) != null,
);
const PICTURE_SHAPES = [
	{ shape: 'widescreen', icon: RectangleHorizontal },
	{ shape: 'vertical', icon: RectangleVertical },
	{ shape: 'match-feed', icon: Proportions },
] as const;
const platformCaps = $derived(capabilities?.platform ?? platformCapsForHardware(hardware));
// Bitrate clamps to the board's real window (encoder.bitrate_range), falling
// back to the schema-wide range only until the contract arrives.
const BITRATE = $derived(bitrateBoundsFromCaps(capabilities));
// The codecs the operator may pick once they opt out of the automatic format:
// exactly what intersectCaps offers on this platform, nothing it does not.
const manualChoices = $derived(manualCodecs(intersectCaps(platformCaps, undefined, STREAMING_MODE)));
const namedAutomaticCodec = $derived(automaticCodec(capabilities));
const automaticLabel = $derived(
	namedAutomaticCodec
		? m["live.encoder.format.automatic"]({ codec: codecLabel(namedAutomaticCodec) })
		: m["live.encoder.format.automaticUnknown"](),
);
const uvcH265Sources = $derived(uvcH265SourcesFromSources(sourcesMessage));
// ── i18n key resolver (mirrors the legacy EncoderCard helper) ──────────────────
const t = resolveMessageKey;

// Probed hardware formats (resolution/framerate/media-type) surfaced inline.
const probedCaps = $derived(probedCapsFromSources(sourcesMessage, t));

// A disabled framerate option's title = its capability reason plus its OWN
// "available elsewhere" hint (per-option: different rates disabled at the same
// resolution get different hints). No hint → the plain reason; no new literals.
function framerateOptionTitle(option: FramerateOption): string | undefined {
	if (!option.reason) return undefined;
	const reason = t(option.reason);
	if (!option.hint) return reason;
	const hint = m["live.encoder.fpsAvailableAt"]({
		fps: option.hint.fps,
		resolution: getResolutionLabel(option.hint.resolution),
	});
	return `${reason} \u2014 ${hint}`;
}

// ── Editable working copy (seeded when the dialog opens) ───────────────────────
let localResolution = $state<Resolution>('1080p');
let localFramerate = $state<Framerate>(30);
let localBitrate = $state<number>(BITRATE_DEFAULT_MIN);
// Keep partial numbers out of the slider until the edit is committed.
let bitrateDraft = $state<number | undefined>(BITRATE_DEFAULT_MIN);
let localOverlay = $state(false);
// Output format: `undefined` = the engine's automatic format, a codec = the
// operator's own pick (the manual switch is on exactly then). Written only when it
// differs from the open-time seed.
let localCodec = $state<VideoCodec | undefined>(undefined);
let seededCodec = $state<VideoCodec | undefined>(undefined);
const manualOn = $derived(localCodec !== undefined);

// Adaptive bitrate: on for a saved `adaptive`, `aimd` or nothing. Written only
// when the operator flips it, so a saved `aimd` survives an unrelated save.
let seededBalancer = $state<BalancerAlgorithm | undefined>(undefined);
let localAdaptive = $state(true);
const balancerChanged = $derived(!isStreaming && localAdaptive !== (seededBalancer !== 'fixed'));
const effectiveBalancer = $derived<BalancerAlgorithm | undefined>(
	balancerChanged ? (localAdaptive ? 'adaptive' : 'fixed') : seededBalancer,
);

// The saved same-codec passthrough policy. Save writes it only when the operator
// flipped the camera-stream switch; the legacy notice's reset saves `auto` on its own.
let localPassthrough = $state<VideoPassthrough>('auto');
let seededPassthrough = $state<VideoPassthrough>('auto');
let resettingPassthrough = $state(false);

// A Start in another tab locks both switches. Discard only their idle edits.
$effect(() => {
	if (open && isStreaming) {
		localAdaptive = seededBalancer !== 'fixed';
		localPassthrough = seededPassthrough;
	}
});

// Backup-camera rate policy. `retime` is the device's own default, so an
// unconfigured board seeds there rather than onto an unstated choice.
let localFailoverPolicy = $state<FailoverRatePolicy>('retime');

// Nothing saved reads as widescreen, the shape every stream had before this choice.
// The dialog shows the shape the stream runs: a saved choice the engine or the
// layout cannot run stays saved, and an untouched Save does not rewrite it.
function runningPictureShape(saved: PictureShape | undefined): PictureShape {
	return effectivePictureShape(saved, { takesShape: pictureShapeOffered, twoCameras });
}
let localPictureShape = $state<PictureShape>('widescreen');
let seededPictureShape = $state<PictureShape>('widescreen');

function setPictureShape(shape: PictureShape): void {
	if (shape !== 'widescreen' && twoCameras) return;
	localPictureShape = shape;
}

// Whether the last bitrate commit was snapped into the board window (drives the
// inline "adjusted to the supported range" notice).
let bitrateClamped = $state(false);

// Seed snapshot captured on open: edits are measured against these so a
// restart-required field changed mid-stream can be badged "applies on next start".
let seededResolution = $state<Resolution>('1080p');
let seededFramerate = $state<Framerate>(30);
// The rest of the open-time snapshot: Save writes a setting only when the operator
// moved it away from what the dialog showed at open.
let seededBitrate = $state<number>(BITRATE_DEFAULT_MIN);
let seededOverlay = $state(false);
let seededFailoverPolicy = $state<FailoverRatePolicy>('retime');

// Each open seeds from the saved device config or the federated host's settings,
// never from the last submission, which the device may not have saved.
let seeded = $state(false);
// The saved choice the draft belongs to. When the operator picks a new input while the
// dialog is open (in the Source section, or on another page) the draft is RE-seeded from
// the NEW active config and a calm note is surfaced — never a silent swap. The same
// camera under a new number keeps the draft (`isNewPick`). Federation-safe: with no
// source in config nothing is ever a new pick.
let seededChoice: Pick<ConfigMessage, 'source' | 'source_stable_id'> = {};
let sourceChangedNote = $state(false);
let programSeed = $state.raw<Props['liveProgram']>();

function seedDraft(fromSaved: boolean): void {
	programSeed = liveProgram;
	({ resolution: localResolution, framerate: localFramerate } = liveProgram ??
		seededAxisSelection(axes, {
			resolution: fromSaved ? savedConfig?.resolution : config?.resolution ?? savedConfig?.resolution,
			framerate: fromSaved ? savedConfig?.framerate : config?.framerate ?? savedConfig?.framerate,
		}));
	if (fromSaved) {
		// Re-seed from the new active config when the operator switches source.
		const seedBitrate = savedConfig?.max_br ?? BITRATE.defaultMin;
		localBitrate = Number.isFinite(seedBitrate) ? seedBitrate : BITRATE.defaultMin;
		localOverlay = savedConfig?.bitrate_overlay ?? false;
		seedFormat();
		localFailoverPolicy = savedConfig?.failover_rate_policy ?? 'retime';
		localPictureShape = runningPictureShape(savedConfig?.picture_shape);
	} else {
		const seedBitrate = config?.bitrate ?? savedConfig?.max_br ?? BITRATE.defaultMin;
		localBitrate = Number.isFinite(seedBitrate) ? seedBitrate : BITRATE.defaultMin;
		localOverlay = config?.bitrateOverlay ?? savedConfig?.bitrate_overlay ?? false;
		seedFormat();
		localFailoverPolicy =
			config?.failoverRatePolicy ?? savedConfig?.failover_rate_policy ?? 'retime';
		localPictureShape = runningPictureShape(config?.pictureShape ?? savedConfig?.picture_shape);
	}
	seededPictureShape = localPictureShape;
	seededResolution = localResolution;
	seededFramerate = localFramerate;
	seededBitrate = localBitrate;
	bitrateDraft = localBitrate;
	seededOverlay = localOverlay;
	seededFailoverPolicy = localFailoverPolicy;
	bitrateClamped = false;
}

// The format keys seed from the device's saved config, so the manual switch is on
// exactly when a `video_codec` is saved. A hosted mount has no saved config of its
// own and passes the host's values on `config` instead.
function seedFormat(): void {
	const saved = savedConfig;
	localCodec = saved ? saved.video_codec : (config?.codec ?? undefined);
	seededBalancer = saved ? saved.balancer : config?.balancer;
	localPassthrough = (saved ? saved.video_passthrough : config?.passthrough) ?? 'auto';
	seededPassthrough = localPassthrough;
	seededCodec = localCodec;
	localAdaptive = seededBalancer !== 'fixed';
}

$effect(() => {
	const choice = {
		source: savedConfig?.source,
		source_stable_id: savedConfig?.source_stable_id,
	};
	if (open && !seeded) {
		seedDraft(false);
		sourceChangedNote = false;
		seeded = true;
	} else if (open && !staleProgram && isNewPick(seededChoice, choice)) {
		seedDraft(true);
		sourceChangedNote = true;
	} else if (__DEVICE_LIVE_PROGRAM__ && open && liveProgram && !programSeed) {
		// Another tab started the stream with this dialog already open.
		applyMode = 'nextStart';
		if (localResolution === seededResolution) localResolution = liveProgram.resolution;
		if (localFramerate === seededFramerate) localFramerate = liveProgram.framerate;
		seededResolution = liveProgram.resolution;
		seededFramerate = liveProgram.framerate;
		programSeed = liveProgram;
	} else if (!open) {
		seeded = false;
		programSeed = undefined;
		sourceChangedNote = false;
	}
	seededChoice = choice;
});

// ── Active source (read-only context) ──────────────────────────────────────────
// A covering or manually switched camera need not be the next Start pick.
const savedSource = $derived(findChosenSource(savedConfig, sourcesMessage?.sources));
const staleProgram = $derived(__DEVICE_LIVE_PROGRAM__ && Boolean(programSeed && (
	!liveProgram ||
	programSeed.session !== liveProgram.session ||
	programSeed.sessionId !== liveProgram.sessionId ||
	programSeed.source.id !== liveProgram.source.id ||
	programSeed.source.stableId !== liveProgram.source.stableId ||
	programSeed.pipeline !== liveProgram.pipeline ||
	programSeed.inputMode !== liveProgram.inputMode ||
	programSeed.missingMain !== liveProgram.missingMain ||
	seededResolution !== liveProgram.resolution ||
	seededFramerate !== liveProgram.framerate
)));
const activeSource = $derived(staleProgram ? undefined : liveProgram?.source ?? savedSource);

// ── The route line: what the device does with the picture ───────────────────
// Live it reports the engine's own answer; before start it follows the saved
// passthrough, the adaptive switch and the active source (resolveRoute).
const route = $derived(
	resolveRoute({
		outputCodec: expectedOutputCodec(localCodec, capabilities, platformCaps),
		balancer: effectiveBalancer,
		passthrough: localPassthrough,
		cameraStreamOffered: cameraOffered,
		source: activeSource,
		pictureShape: runningPictureShape(localPictureShape),
		twoCameras,
		captureEncodes: orientationNeedsEncode({
			source: activeSource,
			saved: savedConfig?.source_orientation,
			takesOrientation: capabilities?.features?.includes(SOURCE_ORIENTATION_FEATURE) === true,
			inputMode: savedConfig?.input_mode,
			resolution: localResolution,
			framerate: localFramerate,
			pictureShape: runningPictureShape(localPictureShape),
		}),
		activeEncode: isStreaming ? activeEncode : null,
	}),
);
const routeText = $derived.by(() => {
	const copy = routeCopy(route);
	return t(copy.key, copy.params);
});
const routeReasonText = $derived.by(() => {
	const key = routeReasonKey(route.reason);
	return key ? t(key) : undefined;
});
const ROUTE_ICON: Record<RouteOutcome, typeof Zap> = {
	untouched: Zap,
	willTryUntouched: Zap,
	sameFormatAdapted: ArrowRightLeft,
	sameFormatFixed: ArrowRightLeft,
	converted: ArrowRightLeft,
	encoded: Cpu,
};
const RouteIcon = $derived(ROUTE_ICON[route.outcome]);
// The camera fixes the bitrate while its own stream goes out untouched.
const passthroughActive = $derived(route.outcome === 'untouched');
const legacyPassthrough = $derived(
	localPassthrough === 'force' || localPassthrough === 'off' ? localPassthrough : undefined,
);

// Sending the camera's own stream means the camera sets the bitrate, so it is the
// operator's explicit choice, offered only with a fixed bitrate on an engine that
// honors it. Turning it off returns to the saved value, or `auto` from a saved `on`.
function setCameraStream(on: boolean): void {
	if (on) localPassthrough = 'on';
	else localPassthrough = seededPassthrough === 'on' ? 'auto' : seededPassthrough;
}

function setManual(on: boolean): void {
	if (!on) {
		localCodec = undefined;
		return;
	}
	const automatic = expectedOutputCodec(undefined, capabilities, platformCaps);
	localCodec = manualChoices.find((codec) => codec === automatic) ?? manualChoices[0];
}

async function resetPassthrough(): Promise<void> {
	if (!onResetPassthrough || resettingPassthrough) return;
	resettingPassthrough = true;
	try {
		if (await onResetPassthrough()) {
			localPassthrough = 'auto';
			seededPassthrough = 'auto';
		}
	} finally {
		resettingPassthrough = false;
	}
}

// Capture kind → coarse device family. Drives the context-line ICON only: a UVC
// dongle (`uvc_h264`) is USB family, so it gets the USB glyph. The visible kind
// label below is the SPECIFIC pipeline/profile ("UVC H.264", "MJPEG", "Cam Link"),
// mirroring SourceSection — never the coarse "USB" collapse.
type SourceKindFamily = 'hdmi' | 'usb' | 'network' | 'other';
function kindFamily(kind: DeviceKind): SourceKindFamily {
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
const SOURCE_KIND_ICON = { hdmi: Cable, usb: Usb, network: Radio, other: Video } as const;
function sourceKindLabel(source: StreamSource): string {
	if (source.origin === 'capture') return t(`live.inputPicker.groups.${source.kind}`);
	if (source.origin === 'network') return t('live.inputPicker.groups.network');
	if (source.origin === 'virtual') return t('live.inputPicker.groups.test');
	return t('live.inputPicker.groups.other');
}
function sourceIcon(source: StreamSource) {
	if (source.origin === 'capture') return SOURCE_KIND_ICON[kindFamily(source.kind)];
	// Colour-bars glyph for the generated test pattern — kept identical to
	// SourceSection's row icon so the same source reads the same on both surfaces.
	if (source.origin === 'virtual') return Columns3;
	if (source.origin === 'network') return Radio;
	return Video;
}

// A withdrawn live offer is not a next-Start draft. Keep the controls locked
// but withdraw their timing claims until the same program is confirmed.
const liveTiming = $derived(isStreaming && !staleProgram);
const resolutionAppliesNextStart = $derived(
	appliesOnNextStart('resolution', liveTiming, localResolution !== seededResolution),
);
const framerateAppliesNextStart = $derived(
	appliesOnNextStart('framerate', liveTiming, localFramerate !== seededFramerate),
);
const pictureShapeAppliesNextStart = $derived(
	appliesOnNextStart('picture_shape', liveTiming, localPictureShape !== seededPictureShape),
);

// A restart-requiring edit while live is the ONLY case that gets a choice. The
// default stays 'nextStart' so a save can never surprise a live broadcast.
const choiceRequired = $derived(
	__DEVICE_LIVE_PROGRAM__ && restartChoiceRequired(liveTiming, [
		...(localResolution !== seededResolution ? ['resolution'] : []),
		...(localFramerate !== seededFramerate ? ['framerate'] : []),
		...(localPictureShape !== seededPictureShape ? ['picture_shape'] : []),
	]),
);
let applyMode = $state<'nextStart' | 'now'>('nextStart');
$effect(() => {
	if (!choiceRequired || !open) applyMode = 'nextStart';
});

// Capability-gated axes: platform ∩ active source ∩ that source's Tier-2 device
// modes (source-keyed — T16). The StreamSource carries its own `modes`, so a
// selected/kind-matched capture device narrows Resolution/Framerate; a coarse /
// modeless source (or no source at all) degrades to the platform offering. Every
// incompatible rung is shown disabled with a reason — never hidden (house rule).
// The selected format is for Start. Only the running codec identifies a live family.
const activeInputMode = $derived(liveProgram ? liveProgram.inputMode : governingInputMode(activeSource));
const orientedOutput = $derived(
	orientedOutputCaps(savedConfig?.source_orientation, {
		source: activeSource,
		inputMode: activeInputMode,
		takesOrientation: capabilities?.features?.includes(SOURCE_ORIENTATION_FEATURE) === true,
		platform: platformCaps,
		pipelines: capabilities?.sources,
	}),
);
const axes = $derived(
	orientedOutput
		? { offered: orientedOutput, deviceModes: undefined, turned: orientedOutput }
		: offeredAxes(hardware, activeSource, STREAMING_MODE, activeInputMode),
);
// A program edit never changes the native ladder or its device-max label.
const offered = $derived(staleProgram
	? { ...axes.offered, resolutions: [], framerates: [] }
	: liveProgram?.offered ?? axes.offered);
const resolutionChoices = $derived(resolutionOptions(offered));
const framerateChoices = $derived(framerateOptionsForResolution(
	liveProgram || staleProgram ? { offered, deviceModes: undefined } : axes, localResolution,
));
const orientedSupport = $derived(
	!liveProgram && orientedOutput ? orientedOutputSupport(orientedOutput, localResolution, localFramerate) : undefined,
);
const resolutionSupported = $derived(orientedSupport?.resolution ?? offered.resolutions.includes(localResolution));
const framerateSupported = $derived(
	orientedSupport?.framerate ??
	framerateChoices.find((option) => option.value === localFramerate)?.supported ?? false,
);
// Current-vs-device-max summary (replaces preset highlighting): the active source's
// real ceiling given platform ∩ source ∩ device modes.
const ceiling = $derived(staleProgram ? undefined : liveProgram ? liveProgram.ceiling : axisCeiling(axes));
const showFormatChip = $derived(captureModeOptions(activeSource).length > 0 && (!liveProgram || !!ceiling));

function axisLabel(size: Resolution): string {
	// The legacy idle 480p label names 854 pixels, but the program tier is 852.
	return (liveProgram || programSeed) && size === '480p'
		? `${size} (${toEngineResolution(size).replace('x', '×')})`
		: getResolutionLabel(size);
}

// Omitted axes come from the running program for Apply, but from the saved
// preset for next Start. Neither pair can authorize a made-up camera mode.
const liveOnly = $derived.by(() => {
	// Only LiveView supplies a running program. Keep native camera checks out of the hosted bundle.
	if (!__DEVICE_LIVE_PROGRAM__) return false;
	if (!liveProgram || (localResolution === seededResolution && localFramerate === seededFramerate)) return false;
	const nextStart = savedConfig && localCodec !== seededCodec
		? { ...savedConfig, video_codec: localCodec }
		: savedConfig;
	return !isNativeProgramEdit(liveProgram, nextStart, {
		resolution: localResolution !== seededResolution ? localResolution : undefined,
		framerate: localFramerate !== seededFramerate ? localFramerate : undefined,
	});
});

// Single coherent bitrate range: slider AND number input share the SAME board
// window (BITRATE.min‥max). The slider is rendered controlled + clamped so an
// out-of-band seed never detaches the thumb from the committed value.
const sliderValue = $derived(clampBitrateToBounds(localBitrate, BITRATE));

// ── Inline validation (schema-derived bounds, no duplicated literals) ──────────
const errors = $derived.by(() => {
	const e: Record<string, string> = {};
	// A correction can enable Save before the field loses focus.
	const bitrate = bitrateDraft ?? localBitrate;
	if (!Number.isFinite(bitrate) || bitrate < BITRATE.min || bitrate > BITRATE.max) {
		e.bitrate = m["validation.bitrateRange"]();
	}
	return e;
});
const isValid = $derived(Object.keys(errors).length === 0);

const codecSupported = $derived(localCodec === undefined || manualChoices.includes(localCodec));
// H.265 on a board with no hardware encoder runs in software, with a CPU caveat.
const h265SoftwareOnly = $derived(!platformCaps.hardware_accelerated);

// Save-time axis/codec re-validation (C7). The draft is re-checked against the
// CURRENT offered set — the SAME derivations that drive each control's
// aria-invalid — so a device unplug that shrinks the offered axes blocks save
// with the SAME resolved disabled-reason copy rendered inline (never a toast).
// Returns the first blocking reason, or undefined when the whole selection is
// offered. Federation-safe: with no source the axes degrade to the coarse
// offering, so the current selection stays valid and save is never blocked.
const axisSaveError = $derived.by<string | undefined>(() => {
	if (staleProgram) return m["live.encoder.applyPhase.reasonRejected"]();
	if (liveOnly && (
		(bitrateDraft ?? localBitrate) !== seededBitrate ||
		localOverlay !== seededOverlay ||
		localCodec !== seededCodec ||
		localFailoverPolicy !== seededFailoverPolicy ||
		localPictureShape !== seededPictureShape
	)) return m["validation.invalid"]();
	if (!resolutionSupported) {
		const option = resolutionChoices.find((choice) => choice.value === localResolution);
		return option?.reason ? t(option.reason) : m["validation.invalid"]();
	}
	if (!framerateSupported) {
		const option = framerateChoices.find((choice) => choice.value === localFramerate);
		return option?.reason ? framerateOptionTitle(option) : m["validation.invalid"]();
	}
	if (!codecSupported) {
		return localCodec === 'h265'
			? m["live.encoder.codecH265Unavailable"]()
			: m["live.education.reason.unsupportedPlatform"]();
	}
	return undefined;
});

// Save is gated on bitrate validity AND the axis/codec re-validation.
const canSave = $derived(!lockReason && isValid && axisSaveError === undefined && (!liveOnly || applyMode === 'now'));

function commitBitrate(raw: number | undefined) {
	if (raw == null || !Number.isFinite(raw)) {
		bitrateDraft = localBitrate;
		return;
	}
	// One clamp shared by the slider and the number input so both snap an
	// out-of-band entry (e.g. 50000 on a 15000-cap board) to the same board window.
	const clamped = clampBitrateToBounds(raw, BITRATE);
	bitrateClamped = clamped !== raw;
	localBitrate = clamped;
	bitrateDraft = clamped;
}

function handleSave() {
	if (bitrateDraft !== localBitrate) commitBitrate(bitrateDraft);
	// Re-validate the draft against the CURRENT offered axes/codec set at save
	// time (defence-in-depth beside the disabled primary button): an axis the
	// hardware no longer offers blocks save and surfaces the inline reason.
	if (!canSave) return;
	const bitrateChanged = localBitrate !== seededBitrate;
	const normalized = normalizeValue(localBitrate, BITRATE.min, BITRATE.max, BITRATE_STEP);
	localBitrate = normalized;

	// This dialog never writes `source`/`pipeline` (the Source section owns the
	// active input). Resolution/framerate stay capability-
	// gated against the active source's override support; when no source is known
	// (federated mount) they pass through and the consumer re-gates on the pipeline.
	const allowResolution = offered.supportsResolutionOverride;
	const allowFramerate = offered.supportsFramerateOverride;
	// Only what the operator changed in this session: an untouched Save carries
	// nothing, so no saved value is rewritten.
	const next: EncoderConfig = {
		resolution:
			allowResolution && localResolution !== seededResolution ? localResolution : undefined,
		framerate: allowFramerate && localFramerate !== seededFramerate ? localFramerate : undefined,
		bitrate: bitrateChanged ? normalized : undefined,
		bitrateOverlay: localOverlay !== seededOverlay ? localOverlay : undefined,
		...(localCodec !== seededCodec ? { codec: localCodec ?? null } : {}),
		...(balancerChanged ? { balancer: localAdaptive ? 'adaptive' : 'fixed' } : {}),
		...(!isStreaming && localPassthrough !== seededPassthrough ? { passthrough: localPassthrough } : {}),
		...(failoverPolicyOffered && localFailoverPolicy !== seededFailoverPolicy
			? { failoverRatePolicy: localFailoverPolicy }
			: {}),
		...(pictureShapeOffered && localPictureShape !== seededPictureShape
			? { pictureShape: localPictureShape }
			: {}),
		applyNow: choiceRequired && applyMode === 'now',
		...(liveOnly && liveProgram ? { temporaryOutputFor: liveProgram.sessionId } : {}),
	};
	// Apply a changed bitrate live; no-op unless currently streaming.
	if (bitrateChanged && !bitrateAwaitsShapeApply(next)) updateMaxBitrate(normalized, isStreaming);

	// Notify LiveView so it can persist the selection via rpc.streaming.setConfig.
	onSave?.(next);

	open = false;
}
</script>

<AppDialog
	bind:open
	closeOnPrimary={false}
	icon={Binary}
	onPrimary={handleSave}
	primaryDisabled={!canSave}
	primaryLabel={m["dialogs.save"]()}
	primaryReason={open ? lockReason : undefined}
	{returnFocus}
	title={m["settings.encoderSettings"]()}
>
	<div class="space-y-5">
		{#if sourceChangedNote}
			<p
				class="text-muted-foreground bg-muted/40 rounded-md border px-3 py-2 text-xs"
				data-testid="encoder-source-changed-note"
				role="status"
			>
				{m["live.encoder.sourceChangedNote"]()}
			</p>
		{/if}

		{#if hardware}
			<div class="text-muted-foreground flex items-center gap-2 text-xs">
				<Cpu aria-hidden={true} class="size-3.5 shrink-0" />
				<span>{getHardwareLabel(hardware, t)}</span>
			</div>
		{/if}

		<!-- Active source (read-only, name + kind): chosen in the Source section, not
		     here. Absent when the config carries no source (e.g. a federated mount). -->
		<div class="space-y-2">
			{#if activeSource && !liveProgram?.missingMain}
				{const SourceIcon = $derived(sourceIcon(activeSource))}
				<div
					class="bg-muted/30 flex items-center gap-2.5 rounded-md border p-2.5"
					data-testid="encoder-active-source"
					data-origin={activeSource.origin}
					data-source-id={activeSource.id}
				>
					<SourceIcon aria-hidden={true} class="text-muted-foreground size-4 shrink-0" />
					<div class="flex min-w-0 flex-col">
						<span class="truncate text-sm font-medium">{sourceLabel(activeSource, t)}</span>
						{#if !liveProgram || !showFormatChip}
							<span class="text-muted-foreground text-xs" data-testid="encoder-active-source-kind">
								{liveProgram && activeInputMode ? t(inputModeLabelKey(activeInputMode)) : sourceKindLabel(activeSource)}
							</span>
						{/if}
					</div>
					<!-- Multi-format devices ONLY: for a single-format source the kind line
					     above already names it, and repeating it reads as a choice that
					     does not exist. Chosen in the Source section, never here. -->
					{#if activeInputMode && showFormatChip}
						<span
							class="bg-primary/10 text-primary ms-auto shrink-0 rounded px-1.5 py-0.5 text-xs font-medium"
							data-input-mode={activeInputMode}
							data-testid="encoder-active-input-mode"
							title={liveProgram ? undefined : m["live.source.modeLadderHint"]()}
						>
							{t(inputModeLabelKey(activeInputMode))}
						</span>
					{/if}
				</div>
			{/if}
			{#if !programSeed && !liveProgram && uvcH265Sources.length > 0}
				<div class="flex flex-wrap items-center gap-1.5">
					{#each uvcH265Sources as uvc (uvc.inputId)}
						<span
							class="bg-primary/10 text-primary inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-xs"
							data-input-id={uvc.inputId}
							data-testid="source-uvc_h265"
						>
							{getSourceLabel(uvc.sourceKind, t)} · {uvc.displayName}
						</span>
					{/each}
				</div>
			{/if}

			<!-- Probed capabilities: the formats each connected device advertises,
			     shown so the operator picks against real hardware caps. -->
			{#if !programSeed && !liveProgram && probedCaps.length > 0}
				<div class="bg-muted/30 space-y-1.5 rounded-md border p-2.5" data-testid="probed-caps">
					<span class="text-muted-foreground text-xs font-medium">
						{m["live.encoder.probedCaps"]()}
					</span>
					{#each probedCaps as device (device.inputId)}
						<div class="space-y-1" data-input-id={device.inputId}>
							<span class="text-foreground text-xs">{device.displayName}</span>
							<div class="flex flex-wrap items-center gap-1">
								{#each device.caps as cap, i (i)}
									<span
										class="bg-card/60 text-muted-foreground text-micro rounded px-1.5 py-0.5 font-mono"
									>
										{cap}
									</span>
								{/each}
							</div>
						</div>
					{/each}
				</div>
			{/if}
		</div>

		<!-- Live preview (#72): the same PreviewCanvas as the Live view, compact so
		     the dialog supplies the chrome. Active-encode-only — it owns its socket
		     + toggle and tears down on dialog close (unmount). -->
		<PreviewCanvas compact />

		<!-- Output format: the engine's automatic format unless the operator opts in to
		     one of the codecs intersectCaps offers (an unoffered codec gets no control),
		     the adaptive-bitrate switch, then one line saying what the device will do. -->
		<section aria-labelledby="encoder-format-heading" class="space-y-2">
			<h3 class="text-sm font-medium" id="encoder-format-heading">{m["settings.videoCodec"]()}</h3>
			<div class="divide-border divide-y rounded-lg border">
				<div class="space-y-2 p-3">
					<p
						class="text-sm font-medium {manualOn ? 'text-muted-foreground' : 'text-foreground'}"
						data-active={!manualOn}
						data-testid="encoder-format-automatic"
					>
						{automaticLabel}
					</p>
					<div class="flex min-h-[44px] items-center justify-between gap-3">
						<Label
							class="text-muted-foreground flex-1 cursor-pointer text-sm font-normal"
							for="encoder-format-manual"
							id="encoder-format-manual-label"
						>
							{m["live.encoder.format.manual"]()}
						</Label>
						<Switch
							checked={manualOn}
							data-testid="encoder-format-manual"
							id="encoder-format-manual"
							onCheckedChange={setManual}
						/>
					</div>
					{#if manualOn}
						<div
							class="bg-muted/40 flex gap-1.5 rounded-md p-1"
							aria-labelledby="encoder-format-manual-label"
							role="radiogroup"
						>
							{#each manualChoices as codec (codec)}
								{const checked = $derived(localCodec === codec)}
								<!-- biome-ignore lint/a11y/useSemanticElements: Each offered codec stages localCodec through this text button, the dialog's segmented-radio pattern; a native radio needs separate label markup and changes its focus model. -->
								<button
									type="button"
									aria-checked={checked}
									class="flex min-h-[44px] flex-1 items-center justify-center rounded-md px-2 py-2 font-mono text-xs font-medium transition-colors motion-reduce:transition-none {checked
										? 'bg-primary/10 text-primary ring-primary ring-1'
										: 'text-muted-foreground hover:bg-primary/5'}"
									data-active={checked}
									data-testid="encoder-format-{codec}"
									onclick={() => (localCodec = codec)}
									role="radio"
								>
									{codecLabel(codec)}
								</button>
							{/each}
						</div>
						<p class="text-muted-foreground text-xs">{m["live.encoder.format.manualHint"]()}</p>
						{#if localCodec === 'h265' && h265SoftwareOnly}
							<p class="text-status-warning text-xs" data-testid="codec-h265-software">
								{m["settings.softwareEncodeWarning"]()}
							</p>
						{/if}
					{/if}
				</div>
				<div class="space-y-1 p-3">
					<div class="flex min-h-[44px] items-center justify-between gap-3">
						<Label class="flex-1 cursor-pointer text-sm font-medium" for="encoder-adaptive">
							{m["live.encoder.adaptive.title"]()}
						</Label>
						<Switch
							aria-describedby={liveTiming ? 'encoder-adaptive-locked' : undefined}
							checked={localAdaptive}
							data-testid="encoder-adaptive"
							disabled={isStreaming}
							id="encoder-adaptive"
							onCheckedChange={(next) => (localAdaptive = next)}
						/>
					</div>
					{#if liveTiming}
						<span id="encoder-adaptive-locked">
							<AppliesNextStart label={m["live.encoder.appliesNextStart"]()} show={true} />
						</span>
					{:else if !isStreaming && !localAdaptive}
						<p class="text-muted-foreground text-xs">{m["live.encoder.adaptive.offHint"]()}</p>
					{/if}
				</div>
				{#if cameraOffered && !localAdaptive}
					<div class="space-y-1 p-3">
						<div class="flex min-h-[44px] items-center justify-between gap-3">
							<Label class="flex-1 cursor-pointer text-sm font-medium" for="encoder-camera-stream">
								{m["live.encoder.cameraStream.title"]()}
							</Label>
							<Switch
								aria-describedby="encoder-camera-stream-hint"
								checked={localPassthrough === 'on'}
								data-testid="encoder-camera-stream"
								disabled={isStreaming}
								id="encoder-camera-stream"
								onCheckedChange={setCameraStream}
							/>
						</div>
						<p class="text-muted-foreground text-xs" id="encoder-camera-stream-hint">
							{m["live.encoder.cameraStream.hint"]()}
						</p>
						{#if liveTiming}
							<AppliesNextStart label={m["live.encoder.appliesNextStart"]()} show={true} />
						{/if}
					</div>
				{/if}
			</div>
			<div
				class="flex items-start gap-2.5 rounded-lg px-3 py-2.5 text-xs {route.outcome === 'untouched'
					? 'bg-primary/5'
					: 'bg-muted/40'}"
				data-route={route.outcome}
				data-testid="encoder-route"
				role="status"
			>
				<RouteIcon
					aria-hidden={true}
					class="mt-px size-3.5 shrink-0 rtl:-scale-x-100 {route.outcome === 'untouched'
						? 'text-primary'
						: 'text-muted-foreground'}"
				/>
				<p class="text-foreground min-w-0 space-y-0.5">
					<span class="block">{routeText}</span>
					{#if routeReasonText}
						<span class="text-muted-foreground block" data-route-reason={route.reason}>
							{routeReasonText}
						</span>
					{/if}
				</p>
			</div>
			{#if legacyPassthrough}
				<div
					class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2"
					data-setting={legacyPassthrough}
					data-testid="encoder-legacy-passthrough"
				>
					<p class="text-muted-foreground min-w-48 flex-1 text-xs">
						{legacyPassthrough === 'force'
							? m["live.encoder.legacy.force"]()
							: m["live.encoder.legacy.off"]()}
					</p>
					{#if onResetPassthrough}
						<Button
							class="min-h-[44px] shrink-0"
							data-testid="encoder-legacy-passthrough-reset"
							disabled={resettingPassthrough}
							onclick={resetPassthrough}
							size="sm"
							variant="outline"
						>
							{m["live.encoder.legacy.reset"]()}
						</Button>
					{/if}
				</div>
			{/if}
		</section>

		<!-- Backup-camera rate policy. Rendered ONLY when the engine advertises the
		     feature: an engine that never did silently ignores the field, and a
		     control there would let an operator save a policy nothing applies. Absent
		     means ZERO nodes, never a disabled control — nothing is being withheld. -->
		{#if failoverPolicyOffered}
			<div class="space-y-2" data-testid="encoder-failover-policy">
				<Label class="text-sm font-medium">{m["live.encoder.failoverPolicy.title"]()}</Label>
				<div
					class="bg-card/40 grid grid-cols-2 gap-1.5 rounded-lg border p-1"
					aria-label={m["live.encoder.failoverPolicy.title"]()}
					role="radiogroup"
				>
					<!-- biome-ignore lint/a11y/useSemanticElements: The offered Retime choice stages localFailoverPolicy as retime; a native radio needs separate label markup and changes this button focus model. -->
					<button
						type="button"
						aria-checked={localFailoverPolicy === 'retime'}
						class="flex min-h-[44px] items-center justify-center rounded-md px-2 py-2 text-xs font-medium transition-colors {localFailoverPolicy === 'retime'
							? 'bg-primary/10 text-primary ring-primary ring-1'
							: 'text-muted-foreground hover:bg-primary/5'}"
						data-active={localFailoverPolicy === 'retime'}
						data-testid="failover-policy-retime"
						onclick={() => (localFailoverPolicy = 'retime')}
						role="radio"
					>
						{m["live.encoder.failoverPolicy.retime"]()}
					</button>
					<!-- biome-ignore lint/a11y/useSemanticElements: The offered Adapt choice stages localFailoverPolicy as adapt; a native radio needs separate label markup and changes this button focus model. -->
					<button
						type="button"
						aria-checked={localFailoverPolicy === 'adapt'}
						class="flex min-h-[44px] items-center justify-center rounded-md px-2 py-2 text-xs font-medium transition-colors {localFailoverPolicy === 'adapt'
							? 'bg-primary/10 text-primary ring-primary ring-1'
							: 'text-muted-foreground hover:bg-primary/5'}"
						data-active={localFailoverPolicy === 'adapt'}
						data-testid="failover-policy-adapt"
						onclick={() => (localFailoverPolicy = 'adapt')}
						role="radio"
					>
						{m["live.encoder.failoverPolicy.adapt"]()}
					</button>
				</div>
				<p class="text-muted-foreground text-xs">{m["live.encoder.failoverPolicy.hint"]()}</p>
			</div>
		{/if}

		<!-- Bitrate LEADS (first-class, out of Advanced): slider + number input share
		     ONE board window (BITRATE.min‥max) and ONE clamp. The controls agree
		     after each commit. In passthrough the camera fixes the bitrate, so
		     both controls disable with a visible reason. -->
		<div class="bg-muted/40 space-y-3 rounded-lg border p-4" data-testid="encoder-bitrate-control">
			<div class="flex items-center justify-between gap-2">
				<Label class="text-sm font-medium" for="encoder-bitrate">{m["settings.bitrate"]()}</Label>
				<span class="bg-primary/10 text-primary rounded-md px-2 py-1 font-mono text-xs">
					{Number.isFinite(localBitrate) ? localBitrate : BITRATE.defaultMin}
				</span>
			</div>
			<LabeledSlider
				disabled={passthroughActive}
				label={m["settings.bitrate"]()}
				max={BITRATE.max}
				min={BITRATE.min}
				onValueChange={commitBitrate}
				step={BITRATE_STEP}
				value={sliderValue}
			/>
			<Input
				id="encoder-bitrate"
				aria-describedby={errors.bitrate ? 'encoder-bitrate-error' : undefined}
				aria-invalid={Boolean(errors.bitrate)}
				class="text-center font-mono"
				disabled={passthroughActive}
				max={BITRATE.max}
				min={BITRATE.min}
				bind:value={bitrateDraft}
				onchange={() => commitBitrate(bitrateDraft)}
				step={BITRATE_STEP}
				type="number"
			/>
			{#if passthroughActive}
				<p
					class="text-muted-foreground bg-muted rounded-md p-2 text-xs"
					data-testid="bitrate-passthrough-disabled"
				>
					{m["live.encoder.passthrough.bitrateFixed"]()}
				</p>
			{/if}
			<p class="text-muted-foreground text-xs" data-testid="bitrate-range-hint">
				{m["live.encoder.bitrateRangeHint"]()}: {BITRATE.min}–{BITRATE.max}
				{m["units.kbps"]()}
			</p>
			{#if bitrateClamped}
				<p class="text-status-warning text-xs" data-testid="bitrate-clamped">
					{m["live.encoder.bitrateClamped"]()}
				</p>
			{/if}
			{#if errors.bitrate}
				<p class="text-destructive text-sm" id="encoder-bitrate-error">{errors.bitrate}</p>
			{/if}
			{#if isStreaming}
				<p class="text-muted-foreground bg-muted rounded-md p-2 text-xs">
					{m["settings.changeBitrateNotice"]()}
				</p>
			{/if}
		</div>

		<!-- Capability-gated Resolution + Framerate axes (offeredAxes): platform ∩
		     source ∩ Tier-2 device modes. A single current-vs-device-max summary line
		     replaces the old preset highlighting. -->
		<div class="space-y-5">
			<div
				class="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
				data-testid="axis-summary"
			>
				<span class="font-medium">{m["live.encoder.axisSelected"]()}:</span>
				<span class="text-foreground font-mono" data-testid="axis-current">
					{axisLabel(localResolution)} · {getFramerateLabel(localFramerate)}
				</span>
				{#if ceiling}
					<span aria-hidden={true}>·</span>
					<span>{m["live.encoder.axisDeviceMax"]()}:</span>
					<span class="text-foreground font-mono" data-testid="axis-device-max">
						{ceiling.resolution ? axisLabel(ceiling.resolution) : '\u2014'} · {ceiling.framerate
							? getFramerateLabel(ceiling.framerate)
							: '\u2014'}
					</span>
				{/if}
			</div>

			<!-- Picture shape, beside Resolution and for every source, network inputs
			     included. Only an engine that advertises it gets the control (zero nodes
			     otherwise). Beside two cameras every shape but widescreen stays visible,
			     unavailable, with the reason on screen and tied to the option. On a phone
			     Match the feed takes a row of its own, so no language is cut. -->
			{#if pictureShapeOffered}
				<div class="space-y-2" data-testid="encoder-picture-shape">
					<div class="flex items-center justify-between gap-2">
						<span class="inline-flex items-center gap-1 text-sm font-medium">
							{m["live.encoder.pictureShape.title"]()}
							<InfoPopover
								body={m["live.encoder.pictureShape.tooltip"]()}
								testId="picture-shape-info"
								title={m["live.encoder.pictureShape.title"]()}
							/>
						</span>
						<AppliesNextStart
							show={pictureShapeAppliesNextStart}
							label={m["live.encoder.appliesNextStart"]()}
							data-testid="picture-shape-applies-next-start"
						/>
					</div>
					<div
						class="bg-card/40 grid grid-cols-2 gap-1.5 rounded-lg border p-1 sm:grid-cols-3"
						aria-label={m["live.encoder.pictureShape.title"]()}
						role="radiogroup"
					>
						{#each PICTURE_SHAPES as { shape, icon: ShapeIcon } (shape)}
							{const checked = $derived(localPictureShape === shape)}
							{const blocked = $derived(shape !== 'widescreen' && twoCameras)}
							<!-- biome-ignore lint/a11y/useSemanticElements: Each shape stages localPictureShape through this text button, the dialog's segmented-radio pattern; a blocked option keeps its focus and announces its reason, which a disabled native radio cannot. -->
							<button
								type="button"
								aria-checked={checked}
								aria-describedby={blocked ? 'picture-shape-reason' : undefined}
								aria-disabled={blocked ? 'true' : undefined}
								class="flex min-h-[44px] items-center justify-center gap-2 rounded-md px-2 py-2 text-xs font-medium transition-colors last:col-span-2 motion-reduce:transition-none sm:last:col-span-1 {checked
									? 'bg-primary/10 text-primary ring-primary ring-1'
									: blocked
										? 'text-muted-foreground cursor-not-allowed opacity-60'
										: 'text-muted-foreground hover:bg-primary/5'}"
								data-active={checked}
								data-testid="picture-shape-{shape}"
								onclick={() => setPictureShape(shape)}
								role="radio"
							>
								<ShapeIcon aria-hidden={true} class="size-4 shrink-0" />
								{m[`live.encoder.pictureShape.${shape}`]()}
							</button>
						{/each}
					</div>
					{#if twoCameras}
						<p
							class="text-muted-foreground text-xs"
							data-testid="picture-shape-reason"
							id="picture-shape-reason"
						>
							{m["live.encoder.pictureShape.needsOneCamera"]()}
						</p>
					{:else}
						<p class="text-muted-foreground text-xs" data-testid="picture-shape-hint">
							{localPictureShape === 'match-feed'
								? m["live.encoder.pictureShape.matchFeedHint"]()
								: m["live.encoder.pictureShape.hint"]()}
						</p>
					{/if}
				</div>
			{/if}

			<!-- Resolution: every rung is shown; rungs outside the capability-offered
			     set render disabled (aria-disabled + reason title), never hidden. -->
			<div class="space-y-2">
				<div class="flex items-center justify-between gap-2">
					<Label class="text-sm font-medium" for="encoder-resolution">
						{m["settings.encodingResolution"]()}
					</Label>
					<AppliesNextStart
						show={resolutionAppliesNextStart && !liveOnly && applyMode === 'nextStart'}
						label={m["live.encoder.appliesNextStart"]()}
						data-testid="resolution-applies-next-start"
					/>
				</div>
				<Select.Root
					onValueChange={(value) => (localResolution = value as Resolution)}
					type="single"
					value={localResolution}
				>
					<Select.Trigger
						id="encoder-resolution"
						disabled={staleProgram}
						aria-invalid={!resolutionSupported}
						class="w-full"
					>
						{localResolution
							? axisLabel(localResolution)
							: m["settings.selectEncodingResolution"]()}
					</Select.Trigger>
					<Select.Content>
						<Select.Group>
							{#each resolutionChoices as option (option.value)}
								<Select.Item
									aria-disabled={option.supported ? undefined : 'true'}
									data-testid="resolution-option"
									disabled={!option.supported}
									label={axisLabel(option.value)}
									title={option.reason ? t(option.reason) : undefined}
									value={option.value}
								></Select.Item>
							{/each}
						</Select.Group>
					</Select.Content>
				</Select.Root>
			</div>

			<!-- Framerate: same capability filtering as resolution — incompatible
			     rates render disabled with a reason, never hidden. -->
			<div class="space-y-2">
				<div class="flex items-center justify-between gap-2">
					<Label class="text-sm font-medium" for="encoder-framerate">
						{m["settings.framerate"]()}
					</Label>
					<AppliesNextStart
						show={framerateAppliesNextStart && !liveOnly && applyMode === 'nextStart'}
						label={m["live.encoder.appliesNextStart"]()}
						data-testid="framerate-applies-next-start"
					/>
				</div>
				<Select.Root
					onValueChange={(value) => (localFramerate = parseFloat(value) as Framerate)}
					type="single"
					value={String(localFramerate)}
				>
					<Select.Trigger
						id="encoder-framerate"
						disabled={staleProgram}
						aria-invalid={!framerateSupported}
						class="w-full"
					>
						{localFramerate ? getFramerateLabel(localFramerate) : m["settings.selectFramerate"]()}
					</Select.Trigger>
					<Select.Content>
						<Select.Group>
							{#each framerateChoices as option (option.value)}
								<Select.Item
									aria-disabled={option.supported ? undefined : 'true'}
									data-testid="framerate-option"
									disabled={!option.supported}
									label={getFramerateLabel(option.value)}
									title={framerateOptionTitle(option)}
									value={String(option.value)}
								></Select.Item>
							{/each}
						</Select.Group>
					</Select.Content>
				</Select.Root>
			</div>

			<!-- Bitrate overlay toggle -->
			<div class="flex items-center justify-between gap-3 rounded-lg border p-3">
				<Label class="flex-1 cursor-pointer text-sm" for="encoder-overlay">
					{m["settings.enableBitrateOverlay"]()}
				</Label>
				<LabeledSwitch
					checked={localOverlay}
					label={m["settings.enableBitrateOverlay"]()}
					onCheckedChange={(value) => (localOverlay = value)}
				/>
			</div>
		</div>

		<!-- Save-time re-validation reason (C7): an axis/codec the hardware no longer
		     offers blocks save; the resolved disabled-reason renders inline here,
		     never as a toast. -->
		{#if axisSaveError}
			<p class="text-destructive text-sm" data-testid="encoder-save-blocked" role="alert">
				{axisSaveError}
			</p>
		{/if}

		<!-- Explicit apply-timing choice. Only rendered for a restart-requiring
		     edit made mid-stream, and pre-selected to the existing next-start
		     behaviour so Save can never restart a live broadcast by surprise. -->
		{#if __DEVICE_LIVE_PROGRAM__ && choiceRequired}
			<fieldset
				class="space-y-2 rounded-lg border p-3"
				data-testid="encoder-apply-choice"
			>
				<legend class="px-1 text-sm font-medium">
					{m["live.encoder.applyChoice.title"]()}
				</legend>
				<p class="text-muted-foreground text-xs">
					{m["live.encoder.applyChoice.description"]()}
				</p>
				<label class="flex cursor-pointer items-start gap-2 text-sm">
					<input
						bind:group={applyMode}
						class="mt-0.5"
						data-testid="encoder-apply-next-start"
						disabled={liveOnly}
						name="encoder-apply-mode"
						type="radio"
						value="nextStart"
					/>
					<span>{m["live.encoder.applyChoice.nextStart"]()}</span>
				</label>
				<label class="flex cursor-pointer items-start gap-2 text-sm">
					<input
						bind:group={applyMode}
						class="mt-0.5"
						data-testid="encoder-apply-now"
						name="encoder-apply-mode"
						type="radio"
						value="now"
					/>
					<span>{m["live.encoder.applyChoice.now"]()}</span>
				</label>
			</fieldset>
		{/if}
	</div>
</AppDialog>
