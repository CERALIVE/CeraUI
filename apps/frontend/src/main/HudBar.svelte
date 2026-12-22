<script lang="ts">
import { formatBitrate, formatCurrent, formatRelativeTime, formatTemp, formatVoltage } from '@ceraui/i18n/formatters';
import { directionFor, getLocale, m } from '@ceraui/i18n/svelte';
import ActivityIcon from '@lucide/svelte/icons/activity';
import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
import CircleDotIcon from '@lucide/svelte/icons/circle-dot';
import CircleHelpIcon from '@lucide/svelte/icons/circle-help';
import CircleXIcon from '@lucide/svelte/icons/circle-x';
import ClockIcon from '@lucide/svelte/icons/clock';
import EthernetPortIcon from '@lucide/svelte/icons/ethernet-port';
import InfoIcon from '@lucide/svelte/icons/info';
import RadioTowerIcon from '@lucide/svelte/icons/radio-tower';
import ThermometerIcon from '@lucide/svelte/icons/thermometer';
import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
import WifiIcon from '@lucide/svelte/icons/wifi';
import ZapIcon from '@lucide/svelte/icons/zap';
import { tick, untrack } from 'svelte';
import Badge from '$lib/components/custom/Badge.svelte';
import BondConstellation from '$lib/components/custom/BondConstellation.svelte';
import BufferingIndicator from '$lib/components/custom/BufferingIndicator.svelte';
import LinkBadge from '$lib/components/custom/LinkBadge.svelte';
import LinkIndicator from '$lib/components/custom/LinkIndicator.svelte';
import * as Popover from '$lib/components/ui/popover';
import * as Sheet from '$lib/components/ui/sheet';
import { getStalenessState, type StalenessState } from '$lib/helpers/staleness';
import { isOperationPending } from '$lib/rpc/async-operation.svelte';
import { statusFieldIsCurrent } from '$lib/rpc/status-field-order';
import { getStreamingAttemptGeneration } from '$lib/rpc/streaming-optimism.svelte';
import { getStatus } from '$lib/rpc/subscriptions.svelte';
import { getBufferingState } from '$lib/stores/buffering.svelte';
import { getDisplayProfile, getDisplayRefreshNonce, prefersEinkTheme } from '$lib/stores/display-profile.svelte';
import { getHudState, getSocTelemetry } from '$lib/stores/hud.svelte';
import { getStreamHealthRollup, getStreamHealthState, type HealthIndicator, type HealthRollup } from '$lib/stores/stream-health.svelte';
import { UNCONFIRMED_STOP_OPERATION, UNCONFIRMED_STREAM_LIFECYCLES } from '$lib/streaming/unconfirmed-stream';
import { operatorStopUnresolved, startRecoveryUnknown } from '$lib/streaming/unresolved-stream-actions.svelte';
import type { LinkSignal } from '$lib/types/hud';
import { cn } from '$lib/utils';
import { visibleLinkCount } from './hud-links-overflow';

// Rollup state is coded by ICON SHAPE, not color alone — a check, warning
// triangle, cross, and query glyph stay distinguishable on monochrome / e-ink
// panels and to colorblind users. Color is layered on top as a secondary cue.
const HEALTH_ICON: Record<HealthIndicator, typeof CircleCheckIcon> = {
	healthy: CircleCheckIcon,
	degraded: TriangleAlertIcon,
	dead: CircleXIcon,
	// `idle` is the calm standing-by posture — a filled dot, never the red cross.
	idle: CircleDotIcon,
	unknown: CircleHelpIcon,
};
const HEALTH_ICON_COLOR: Record<HealthIndicator, string> = {
	healthy: 'text-status-success',
	degraded: 'text-status-warning',
	dead: 'text-status-error',
	idle: 'text-status-neutral',
	unknown: 'text-status-neutral',
};

let { class: className }: { class?: string } = $props();
const detailsDescriptionId = $props.id();

let open = $state(false);

// Full reactive HUD snapshot — re-derives as getters / staleness clock change.
const hud = $derived(getHudState());
const loc = $derived(getLocale());

// The device retains either streaming flag during reconciliation. A true flag
// can still offer Stop in LiveView without proving that media is going out.
type HudLifecycle = 'live' | 'idle' | 'offline' | 'unknown';
const lifecycle = $derived.by<HudLifecycle>(() => {
	if (hud.isFullyStale) return 'offline';
	const status = getStatus();
	const phase = status?.stream_lifecycle;
	if (
		!statusFieldIsCurrent('is_streaming') ||
		status?.stop_restart_required ||
		(phase !== undefined && UNCONFIRMED_STREAM_LIFECYCLES.has(phase))
	) return 'unknown';
	if (hud.isStreaming) return 'live';
	if (
		operatorStopUnresolved() ||
		startRecoveryUnknown(getStreamingAttemptGeneration()) ||
		(phase === 'stopping' && isOperationPending(UNCONFIRMED_STOP_OPERATION))
	) return 'unknown';
	return 'idle';
});
const isOffline = $derived(lifecycle === 'offline');
const isLive = $derived(lifecycle === 'live');
const isUnknown = $derived(lifecycle === 'unknown');

// Bitrate honesty: it is a LIVE streaming value, so it is shown ONLY while
// genuinely live. Idle/offline render "—" (absence rendered as absence).
// Dimming is reserved for aging-while-streaming (live + stale) and NEVER
// applies to an idle/offline absence.
const bitrateDimmed = $derived(isLive && hud.isBitrateStale);

// The headline number is the MEASURED bond throughput when srtla_send reports
// one, and only otherwise the engine's target. `hud.bitrateKbps` is a
// control-loop SETPOINT: a board session held it at a steady 4.1 Mbps while the
// engine's own watchdog logged "frames-not-advancing" and nothing left the
// device — so it can state "streaming at 4.1 Mbps" and "streaming nothing"
// identically. The measured figure cannot. The target stays on screen as a
// labelled qualifier because it is genuinely useful context, just not the
// answer to "what am I sending".
const measuredKbps = $derived(isLive ? hud.measuredBitrateKbps : null);
const isBitrateMeasured = $derived(measuredKbps != null);
const primaryBitrateKbps = $derived(measuredKbps ?? (isLive ? hud.bitrateKbps : null));
const bitrateText = $derived(
	primaryBitrateKbps != null ? formatBitrate(loc)(primaryBitrateKbps) : '—',
);
const bitrateHeading = $derived(isBitrateMeasured ? m["hud.bitrate"]() : m["hud.bitrateTarget"]());
// Marks an unmeasured headline as the setpoint for text surfaces (accessible
// name, live region) whose heading cannot carry that distinction visually.
const targetQualifierSuffix = $derived(
	!isBitrateMeasured && primaryBitrateKbps != null ? ` (${m["hud.bitrateTarget"]()})` : '',
);
const bitrateHint = $derived(
	isBitrateMeasured ? m["hud.bitrateMeasuredHint"]() : m["hud.bitrateTargetHint"](),
);

// Shown only when the measured figure has taken the headline — otherwise the
// target IS the headline and repeating it would be noise.
const showTargetQualifier = $derived(isBitrateMeasured && hud.bitrateKbps != null);
const bitrateTargetText = $derived(
	hud.bitrateKbps != null ? formatBitrate(loc)(hud.bitrateKbps) : '—',
);

// `bitrateCeilingKbps` is what the operator configured; it differs from the
// target whenever the adaptive controller has throttled down, and showing only
// the ceiling is what made a protective reduction look like the device ignoring
// the setting. It qualifies the TARGET, never the measurement.
const bitrateBelowLimit = $derived(isLive && hud.isBitrateBelowCeiling);
const bitrateLimitText = $derived(hud.bitrateCeilingKbps != null ? formatBitrate(loc)(hud.bitrateCeilingKbps) : '—');

// Store-and-forward buffering (Task 34): null until the engine advertises it.
const buffering = $derived(getBufferingState());

// Stream-health rollup (Task 13/14): tri-state liveness surfaced as a dot.
// A retained positive or idle rollup cannot settle uncertainty. Keep warnings.
function visibleHealth(state: HealthIndicator): HealthIndicator {
	// Live can be confirmed before the first health sample of this stream.
	if (isLive && state === 'idle') return 'unknown';
	return isUnknown && (state === 'healthy' || state === 'idle') ? 'unknown' : state;
}
const health = $derived(visibleHealth(getStreamHealthState()));
// A dead sender leaves the session open with nothing going out: the red health
// word says so, and nothing here may call that Live.
const isSending = $derived(isLive && health !== 'dead');
const HealthIcon = $derived(HEALTH_ICON[health]);
const healthIconColor = $derived(HEALTH_ICON_COLOR[health]);
// On phones, keep warning words and hide the secondary idle/unknown verdict
// when there is no live stream. Wider layouts retain all verdicts.
const healthNeedsWord = $derived(health === 'degraded' || health === 'dead');
const hideCompactHealth = $derived(!isLive && (health === 'idle' || health === 'unknown'));
const bufferWarning = $derived(buffering?.active === true && healthNeedsWord);
const healthLabel = $derived(
	health === 'healthy'
		? m["hud.healthHealthy"]()
		: health === 'degraded'
			? m["hud.healthDegraded"]()
			: health === 'dead'
				? m["hud.healthDead"]()
				: health === 'idle'
					? m["hud.healthIdle"]()
					: m["hud.healthUnknown"](),
);

// Stream-health rollup DETAIL (Task 15): the per-subsystem breakdown
// (process / frames / SRT / bond) the backend already rolls up, surfaced in the
// expandable HUD sheet. Under the e-ink / mono profile it is FROZEN like the
// kiosk HUD: the live read is untracked so an incoming broadcast can never
// repaint the e-paper, and the only re-sample is a manual display refresh
// (the Task 12 nonce). On lcd it tracks the live broadcast.
const isEink = $derived(prefersEinkTheme(getDisplayProfile()));
let frozenRollup = $state<HealthRollup | null>(getStreamHealthRollup());
$effect(() => {
	void getDisplayRefreshNonce();
	if (isEink) {
		untrack(() => {
			frozenRollup = getStreamHealthRollup();
		});
	}
});
const rollup = $derived(isEink ? frozenRollup : getStreamHealthRollup());
const rollupState = $derived(visibleHealth(rollup?.state ?? 'unknown'));
const RollupIcon = $derived(HEALTH_ICON[rollupState]);
const rollupIconColor = $derived(HEALTH_ICON_COLOR[rollupState]);
const rollupLabel = $derived(
	rollupState === 'healthy'
		? m["hud.healthHealthy"]()
		: rollupState === 'degraded'
			? m["hud.healthDegraded"]()
			: rollupState === 'dead'
				? m["hud.healthDead"]()
				: rollupState === 'idle'
					? m["hud.healthIdle"]()
					: m["hud.healthUnknown"](),
);

// Top reason behind a non-healthy rollup (Task 16): the backend names the
// failing subsystem and a short detail (e.g. "1 of 3 links down"). Surfaced as a
// secondary label so an operator sees WHY at a glance, not just the dot.
const healthReason = $derived(rollup && rollup.state !== 'healthy' ? rollup.reason : undefined);

// SoC telemetry — temp / voltage / current, already parsed by the store
// (parseSensorNumber / parseVolts / parseCurrentAmps). Each value routes
// through getStalenessState so the compact bar degrades honestly: 'stale'
// dims, 'nodata' shows a dash — never a fresh-looking aged value.
// SoC telemetry — the COMPACT strip surfaces temperature ONLY (one chip);
// voltage / current live in the expandable sheet's sensors line. The temp value
// routes through getStalenessState so the strip chip degrades honestly: 'stale'
// dims, 'nodata' shows a dash — never a fresh-looking aged value.
const soc = $derived(getSocTelemetry());
const socUpdatedAt = $derived(hud.lastUpdatedAt.sensors);
const tempState = $derived<StalenessState>(getStalenessState(soc.temp, socUpdatedAt, soc.isStale));
const tempText = $derived(soc.temp != null ? formatTemp(loc)(soc.temp) : '—');
// Phones drop the "C": "45.5°". The chip's accessible name keeps the unit.
const tempShortText = $derived(
	soc.temp != null && Number.isFinite(soc.temp) ? `${soc.temp.toLocaleString(loc, { maximumFractionDigits: 1 })}°` : '—',
);

// Link badges show whole or not at all, from the first; a count after them
// says how many more Details lists. One measurement decides which badges show,
// the count, the room kept for it and what the compact accessibility tree
// lists (`hud-links-overflow.ts`): the links area and every badge are
// observed, so a narrower strip, a wider badge or a new link all count again.
// Telemetry ticks that keep the same links reuse the observer.
let linksArea = $state<HTMLElement | null>(null);
let linksEl = $state<HTMLElement | null>(null);
let countProbe = $state<HTMLElement | null>(null);
let visibleLinks = $state<number | null>(null);
let countWidth = $state(0);
let countGap = $state(0);
const shownLinks = $derived(Math.min(visibleLinks ?? hud.links.length, hud.links.length));
const hiddenLinks = $derived(hud.links.length - shownLinks);
const linkKeys = $derived(hud.links.map((l) => l.linkIndex).join(','));
$effect(() => {
	const area = linksArea;
	const el = linksEl;
	const probe = countProbe;
	void linkKeys;
	if (!area || !el) return;
	const px = (v: string) => Number.parseFloat(v) || 0;
	const update = () => {
		const badges = [...el.querySelectorAll<HTMLElement>(':scope > [data-link-badge]')];
		const box = area.getBoundingClientRect();
		const width = Math.ceil(probe?.getBoundingClientRect().width ?? 0);
		const gap = px(getComputedStyle(area).columnGap);
		countWidth = width;
		countGap = gap;
		visibleLinks = visibleLinkCount({
			area: { width: box.width, height: box.height },
			badges: badges.map((b) => b.getBoundingClientRect().width),
			gap: px(getComputedStyle(el).columnGap),
			countWidth: width,
			countGap: gap,
		});
	};
	// The effect can be torn down before the tick: measure and observe nothing then.
	let disposed = false;
	const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
	void tick().then(() => {
		if (disposed) return;
		for (const target of [area, probe, ...el.querySelectorAll(':scope > [data-link-badge]')]) {
			// Border box: padding counts as a wider badge too.
			if (target) ro?.observe(target, { box: 'border-box' });
		}
		update();
	});
	return () => {
		disposed = true;
		ro?.disconnect();
	};
});

const linkColor = (link: LinkSignal) => `var(--link-${link.linkIndex + 1})`;

function lastSeen(ts: number | null): string | null {
	if (ts == null) return null;
	return formatRelativeTime(loc)(new Date(ts));
}

// Relative "last seen" for the streaming signal — reused by the offline verdict
// ("No signal · last seen …") and the live/idle subtitle ("Last updated …").
const streamingLastSeen = $derived(lastSeen(hud.lastUpdatedAt.streaming));

// Polite live-region announcement of the HUD telemetry. The raw values change
// every tick; announcing each one would flood a screen reader, so a single
// concise summary (state · bitrate · link count) is DEBOUNCED — only the value
// that survives a quiet window is announced. Detail stays in the expandable
// sheet; this is the at-a-glance read for assistive tech.
const TELEMETRY_ANNOUNCE_DEBOUNCE_MS = 1500;
const standbyLabel = $derived(isUnknown ? m["hud.healthUnknown"]() : m["hud.idle"]());
const telemetrySummary = $derived(
	[
		isOffline ? m["hud.offline"]() : isSending ? m["hud.live"]() : isLive ? healthLabel : standbyLabel,
		`${m["hud.bitrate"]()}: ${bitrateText}${targetQualifierSuffix}`,
		`${m["hud.network"]()}: ${hud.links.length}`,
	].join(' · '),
);
let announcedTelemetry = $state('');
$effect(() => {
	const next = telemetrySummary;
	if (isUnknown || isOffline) announcedTelemetry = '';
	const id = setTimeout(() => {
		announcedTelemetry = next;
	}, TELEMETRY_ANNOUNCE_DEBOUNCE_MS);
	return () => clearTimeout(id);
});

// Accessible names for the compact badges. Each carries its current value AND its
// staleness ("Stale") so assistive tech reads the same degradation the sighted
// dimming conveys — never a fresh-sounding value for an aged reading.
const staleSuffix = (isStale: boolean) => (isStale ? `, ${m["hud.stale"]()}` : '');
// The accessible name ALWAYS leads with "Bitrate", even when the visual heading
// reads "Target": a bare "Target: 4.1 Mbps" tells a screen-reader user nothing
// about what is being targeted. The measured-vs-target distinction rides as a
// qualifier instead, so the fact stays identifiable and the nuance survives.
const bitrateLabel = $derived(
	`${m["hud.bitrate"]()}: ${primaryBitrateKbps != null ? bitrateText : m["hud.noData"]()}` +
		`${targetQualifierSuffix}` +
		`${showTargetQualifier ? `, ${m["hud.bitrateTarget"]()} ${bitrateTargetText}` : ''}` +
		`${bitrateBelowLimit ? `, ${m["hud.bitrateLimit"]()} ${bitrateLimitText}` : ''}${staleSuffix(bitrateDimmed)}`,
);
// The compact strip now shows a single temperature chip; the aria name carries
// just that value + its staleness (voltage / current moved to the sheet).
const socTempLabel = $derived(
	`${m["hud.sensors"]()}: ${m["hud.temperature"]()} ${tempState === 'nodata' ? '—' : tempText}${staleSuffix(soc.isStale)}`,
);
function linkLabel(link: LinkSignal): string {
	const sig = link.signal != null ? `${Math.round(link.signal)}%` : m["hud.noData"]();
	return `${m["hud.network"]()} L${link.linkIndex + 1}: ${sig}${staleSuffix(link.isStale)}`;
}

// Critical-transition announcer (separate from the continuous summary above): a
// SECOND polite region that speaks only the rare, important edges — stream
// started/stopped, a bonded link dropping — so a screen-reader user hears the
// events that matter without the per-tick value noise. Edge-detected against the
// prior render's state (plain locals, not runes, so the compare never re-triggers
// the effect) and debounced so a burst coalesces to its final message.
const activeLinkCount = $derived(hud.links.filter((link) => link.isConnected).length);
let announcedTransition = $state('');
let prevLive: boolean | undefined;
let prevActiveLinks = 0;
$effect(() => {
	// A gap breaks the comparison. The first fresh verdict is a baseline,
	// not evidence that a start or stop happened while the state was unknown.
	const live = isUnknown || isOffline ? undefined : isSending;
	const links = activeLinkCount;
	let message: string | undefined;
	if (live === undefined) announcedTransition = '';
	if (live === true && prevLive === false) {
		message = m["hud.announceStreamStarted"]();
	} else if (live === false && prevLive === true) {
		message = m["hud.announceStreamStopped"]();
	} else if (links < prevActiveLinks) {
		message = m["hud.announceLinkDropped"]();
	}
	prevLive = live;
	prevActiveLinks = links;
	if (message === undefined) return;
	const next = message;
	const id = setTimeout(() => {
		announcedTransition = next;
	}, TELEMETRY_ANNOUNCE_DEBOUNCE_MS);
	return () => clearTimeout(id);
});
</script>

{#snippet miniBars(link: LinkSignal)}
	<LinkIndicator
		shape="bars"
		size="sm"
		type={link.type}
		signal={link.signal}
		signalTier={link.signalTier}
		connectionState={link.connectionState}
		linkIndex={link.linkIndex}
	/>
{/snippet}

{#snippet socValue(state: StalenessState, text: string, label: string, short?: string)}
	<span class={cn('shrink-0', state === 'stale' && 'opacity-50')} title={label}>
		{#if state === 'nodata'}
			—
		{:else if short}
			<span class="sm:hidden">{short}</span><span class="hidden sm:inline">{text}</span>
		{:else}
			{text}
		{/if}
	</span>
{/snippet}

{#snippet rollupTile(testid: string, label: string, state: 'ok' | 'bad' | 'unknown', okText: string, badText: string, unknownText: string, okIcon: typeof CircleCheckIcon | null, badIcon: typeof CircleCheckIcon)}
	<div class="bg-secondary/40 flex flex-col gap-1 rounded-lg p-2.5" data-testid={testid} data-state={state}>
		<dt class="text-muted-foreground text-[0.7rem] font-medium">{label}</dt>
		<dd class={cn('inline-flex items-center gap-1 font-medium', state === 'ok' ? 'text-status-success' : state === 'bad' ? 'text-status-warning' : 'text-muted-foreground')}>
			{#if state === 'ok'}
				{#if okIcon}{const OkIcon = $derived(okIcon)}<OkIcon class="size-3.5 shrink-0" aria-hidden="true" />{/if}
				{okText}
			{:else if state === 'bad'}
				{const BadIcon = $derived(badIcon)}
				<BadIcon class="size-3.5 shrink-0" aria-hidden="true" />
				{badText}
			{:else}
				<CircleHelpIcon class="size-3.5 shrink-0" aria-hidden="true" />
				{unknownText}
			{/if}
		</dd>
	</div>
{/snippet}

<span role="status" aria-live="polite" class="sr-only" data-testid="hud-telemetry-status">{announcedTelemetry}</span>
<span role="status" aria-live="polite" class="sr-only" data-testid="hud-transition-status">{announcedTransition}</span>
<span id={detailsDescriptionId} class="sr-only">{m["hud.expandDetails"]()}</span>

<Sheet.Root bind:open>
	<Sheet.Trigger id={`${detailsDescriptionId}-trigger`}>
		{#snippet child({ props })}
			<label
				for={`${detailsDescriptionId}-trigger`}
				data-hud-region
				class={cn(
					'bg-sidebar text-foreground hover:bg-accent/50 relative flex h-12 w-full cursor-pointer items-center gap-1 border-t px-2 text-start text-xs font-medium tracking-wide transition-colors min-[400px]:gap-2 min-[400px]:px-3 sm:gap-3 sm:px-4',
					className,
				)}
			>
				<!--
				  Below `sm` the reason drops onto its own line under the badge instead
				  of being `hidden`: a verdict with no cause is what a narrow-viewport
				  operator cannot recover. The column stays inside the strip's `h-12`
				  box, so `--mobile-dock-height` does not grow.
				-->
				<span data-testid="stream-verdict" class="flex min-w-0 flex-col items-start gap-0.5 sm:flex-row sm:items-center sm:gap-3">
					<!-- Keep the visible verdict as the label; telemetry stays independently accessible. -->
					<button
						{...props}
						type="button"
						aria-labelledby={lifecycle === health
							? `${detailsDescriptionId}-lifecycle`
							: isLive && !isSending
								? `${detailsDescriptionId}-health`
								: `${detailsDescriptionId}-lifecycle ${detailsDescriptionId}-health`}
						aria-describedby={detailsDescriptionId}
						class="pointer-events-none absolute inset-0 border-0 bg-transparent p-0 focus-visible:ring-ring/50 focus-visible:ring-2 focus-visible:outline-none"
					></button>
					<!-- On the inline row the reason gives up space before a warning. -->
					<span class={cn('inline-flex max-w-full min-w-0 items-center gap-1.5 min-[400px]:gap-3', healthNeedsWord && 'sm:shrink-0')}>
						<!-- Lead status badge -->
						{#if isOffline}
							<span
								id={`${detailsDescriptionId}-lifecycle`}
								class="bg-muted text-muted-foreground inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[0.7rem] font-semibold uppercase tracking-wider"
							>
								<ClockIcon class="size-3" aria-hidden="true" />
								{m["hud.offline"]()}
							</span>
						{:else if isSending}
							<span
								id={`${detailsDescriptionId}-lifecycle`}
								class="bg-status-live text-primary-foreground inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[0.7rem] font-semibold uppercase tracking-wider"
							>
								<span class="size-2 rounded-full bg-current motion-safe:animate-pulse"></span>
								{m["hud.live"]()}
							</span>
						{:else if !isLive}
							<span
								id={`${detailsDescriptionId}-lifecycle`}
								class="text-muted-foreground inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[0.7rem] font-semibold uppercase tracking-wider"
							>
								{#if isUnknown}
									<CircleHelpIcon class="size-3" aria-hidden="true" />
								{:else}
									<span class="bg-status-idle size-2 rounded-full"></span>
								{/if}
								{standbyLabel}
							</span>
						{/if}

						<!-- Keep the health word on wider screens and for phone warnings. -->
						<span
							data-testid="stream-health"
							data-state={health}
							class={cn('inline-flex min-w-0 items-center gap-1', hideCompactHealth && 'max-sm:hidden')}
							title="{m["hud.streamHealth"]()}: {healthLabel}"
						>
							<HealthIcon class={cn('size-3.5 shrink-0', healthIconColor)} aria-hidden="true" />
							<span id={`${detailsDescriptionId}-health`} data-health-word class={cn('min-w-0 truncate text-[0.7rem] font-semibold', !healthNeedsWord && 'max-sm:sr-only', bufferWarning && 'max-sm:hidden')}>{healthLabel}</span>
							<span class="sr-only">{m["hud.streamHealth"]()}</span>
						</span>
					</span>

					{#snippet reasonLine(detail: string)}
						<span
							data-testid="stream-health-reason"
							class="text-muted-foreground max-w-[9rem] min-w-0 self-stretch truncate text-[0.7rem] leading-tight font-medium sm:self-auto lg:max-w-[14rem]"
							title={detail}
						>
							{detail}
						</span>
					{/snippet}
					{#if bufferWarning}
						<!-- When buffering crowds phones, the reason gives up room before the warning word. -->
						<span class="flex min-w-0 items-baseline gap-1 self-stretch sm:contents">
							<span data-health-word class="shrink-0 text-[0.7rem] leading-tight font-semibold sm:hidden" aria-hidden="true">{healthLabel}</span>
							{#if healthReason}
								{@render reasonLine(healthReason.detail)}
							{/if}
						</span>
					{:else if healthReason}
						{@render reasonLine(healthReason.detail)}
					{/if}
				</span>

				<!-- Store-and-forward buffering indicator (capability-gated, calm) -->
				<BufferingIndicator state={buffering} />

				<span class="bg-border h-5 w-px shrink-0" aria-hidden="true"></span>

				<!-- Bitrate — live-only; renders "—" when idle/offline (never a dimmed stale number).
				     The headline is the MEASURED bond throughput; the engine's target rides
				     along as a labelled qualifier (and, while throttled, the configured limit
				     after it) so the operator can see the aim beside the actual. -->
				<span
					class={cn('inline-flex shrink-0 items-center gap-1 font-mono tabular-nums', bitrateDimmed && 'opacity-50')}
					role="img"
					aria-label={bitrateLabel}
					title={bitrateBelowLimit ? m["hud.bitrateBelowLimitHint"]() : bitrateHint}
					data-testid="hud-bitrate"
					data-below-limit={bitrateBelowLimit ? 'true' : undefined}
					data-measured={isBitrateMeasured ? 'true' : undefined}
				>
					{#if bitrateDimmed}
						<ClockIcon class="size-3 shrink-0" aria-hidden="true" />
					{/if}
					{bitrateText}
					{#if showTargetQualifier}
						<!-- Below `sm` the strip shows the headline alone; the target and
						     the limit stay in the accessible name and the details sheet. -->
						<span
							class="text-muted-foreground/70 hidden text-[0.7rem] sm:inline"
							data-testid="hud-bitrate-target"
							title={m["hud.bitrateTargetHint"]()}
						>
							{m["hud.bitrateTarget"]()} {bitrateTargetText}
						</span>
					{/if}
					{#if bitrateBelowLimit}
						<!-- A slash between two bitrates reads as a fraction (the
						     StreamTelemetryStrip report); the separator is an
						     `aria-hidden` middot, and the accessible name above already
						     names the ceiling with its own word label. -->
						<span aria-hidden="true" class="text-muted-foreground/40 hidden sm:inline">·</span>
						<span class="text-muted-foreground/70 hidden text-[0.7rem] sm:inline" data-testid="hud-bitrate-limit">
							{bitrateLimitText}
						</span>
					{/if}
				</span>

				<span class="bg-border h-5 w-px shrink-0" aria-hidden="true"></span>

				<!-- Bonded link signals, whole or not at all: badges past the measured
				     count are invisible (out of the accessibility tree too) and wrap
				     onto a second row that the fixed height hides. The count of hidden
				     badges ends the links area, a small gap after it rather than a
				     full strip gap. While badges are hidden the area keeps the count's
				     width, so the verdict's reason gives way rather than the count. The
				     count reads left to right in every direction ("+4"); the probe
				     sizes it for the widest count the links can need. -->
				<span
					bind:this={linksArea}
					data-testid="strip-links-area"
					class="relative flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
					style:min-width={hiddenLinks > 0 && countWidth > 0 ? `${countWidth + countGap}px` : undefined}
				>
					<span
						bind:this={linksEl}
						data-testid="strip-links"
						class="flex h-4 min-w-0 flex-1 flex-wrap content-start items-center gap-2.5 overflow-hidden"
					>
						{#if hud.links.length === 0}
							<span class="text-muted-foreground/60 truncate">{m["hud.noData"]()}</span>
						{:else}
							{#each hud.links as link, i (link.linkIndex)}
								<span
									data-link-badge
									class={cn('inline-flex h-4 shrink-0 items-end gap-1.5', i >= shownLinks && 'invisible', link.isStale && 'opacity-50')}
									role="img"
									aria-label={linkLabel(link)}
								>
									<LinkBadge {link} variant="compact" />
								</span>
							{/each}
						{/if}
					</span>
					{#if hiddenLinks > 0}
						<span
							data-testid="strip-links-more"
							dir="ltr"
							class="text-muted-foreground shrink-0 font-mono text-[0.7rem] whitespace-nowrap tabular-nums"
							style:width={countWidth > 0 ? `${countWidth}px` : undefined}
							role="img"
							aria-label={m["hud.moreLinks"]({ count: hiddenLinks })}
							title={m["hud.moreLinks"]({ count: hiddenLinks })}
						>
							+{hiddenLinks}
						</span>
					{/if}
					{#if hud.links.length > 0}
						<span
							bind:this={countProbe}
							aria-hidden="true"
							class="invisible absolute font-mono text-[0.7rem] whitespace-nowrap tabular-nums"
						>+{hud.links.length}</span>
					{/if}
				</span>

				<span class="bg-border h-5 w-px shrink-0" aria-hidden="true"></span>

				<!-- SoC telemetry: single temperature chip (voltage/current live in the sheet) -->
				<span
					class="inline-flex shrink-0 items-center gap-1.5 font-mono tabular-nums"
					role="img"
					aria-label={socTempLabel}
					title={m["hud.temperature"]()}
				>
					{#if soc.isStale}
						<ClockIcon class="size-3 shrink-0 opacity-50" aria-hidden="true" />
					{:else}
						<ThermometerIcon class="text-muted-foreground hidden size-3.5 shrink-0 min-[400px]:block" aria-hidden="true" />
					{/if}
					{@render socValue(tempState, tempText, m["hud.temperature"](), tempShortText)}
				</span>
			</label>
		{/snippet}
	</Sheet.Trigger>

	<Sheet.Content side="bottom" class="max-h-[85dvh] gap-0 overflow-y-auto">
		<Sheet.Header class="gap-1">
			<Sheet.Title>{m["hud.status"]()}</Sheet.Title>
			<Sheet.Description>
				<span data-testid="hud-sheet-subtitle" data-state={lifecycle}>
					{#if lifecycle !== 'offline' && streamingLastSeen}
						{m["hud.lastUpdated"]()} {streamingLastSeen}
					{/if}
				</span>
			</Sheet.Description>
		</Sheet.Header>

		<div class="flex flex-col gap-4 px-4 pb-6">
			<!-- Streaming -->
			<section class="flex flex-col gap-2">
				<h3 class="text-muted-foreground mb-1 text-xs font-medium">{m["hud.streaming"]()}</h3>

				<BufferingIndicator state={buffering} detailed />

				<!-- 1. ONE verdict line: lifecycle status + health rollup verdict (Task 8/15) -->
				<div class="flex flex-col gap-2 border-b py-2" data-testid="stream-health-detail" data-state={rollupState}>
					<div class="flex items-center justify-between gap-3">
						<span class="text-muted-foreground flex items-center gap-1.5">
							{m["hud.streamHealth"]()}
							<!-- A popover, not a tooltip: the sheet focuses this button when it opens,
							     and a tooltip opens on focus but never on a tap. The `::after` overlay
							     gives the 14px icon a 44px hit area without growing the row, and the panel
							     opens past it (sideOffset) so a second tap still reaches the button. -->
							<Popover.Root>
								<Popover.Trigger
									aria-label={m["hud.streamHealth"]()}
									class="text-muted-foreground/70 hover:text-foreground focus-visible:ring-ring/50 relative inline-flex rounded-full transition-colors after:absolute after:-inset-[15px] focus-visible:ring-2 focus-visible:outline-none"
									data-testid="stream-health-info"
									data-touch-target="hit-area"
									type="button"
								>
									<InfoIcon class="size-3.5" aria-hidden="true" />
								</Popover.Trigger>
								<Popover.Content
									align="start"
									aria-label={m["hud.streamHealth"]()}
									class="max-h-[var(--bits-popover-content-available-height)] max-w-72 overflow-y-auto"
									dir={directionFor(loc)}
									role="dialog"
									sideOffset={16}
								>
									<ul class="flex flex-col gap-1.5 text-xs">
										<li class="flex items-start gap-1.5">
											<CircleCheckIcon class="text-status-success mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
											<span><span class="font-semibold">{m["hud.healthHealthy"]()}:</span> {m["hud.healthExplainHealthy"]()}</span>
										</li>
										<li class="flex items-start gap-1.5">
											<TriangleAlertIcon class="text-status-warning mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
											<span><span class="font-semibold">{m["hud.healthDegraded"]()}:</span> {m["hud.healthExplainDegraded"]()}</span>
										</li>
										<li class="flex items-start gap-1.5">
											<CircleXIcon class="text-status-error mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
											<span><span class="font-semibold">{m["hud.healthDead"]()}:</span> {m["hud.healthExplainDead"]()}</span>
										</li>
										<li class="flex items-start gap-1.5">
											<CircleDotIcon class="text-status-neutral mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
											<span><span class="font-semibold">{m["hud.healthIdle"]()}:</span> {m["hud.healthExplainIdle"]()}</span>
										</li>
									</ul>
								</Popover.Content>
							</Popover.Root>
						</span>
						<span class="inline-flex items-center gap-1.5 font-medium" data-testid="stream-health-state">
							{#if lifecycle === 'offline'}
								<ClockIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
								{m["hud.noSignal"]()}
							{:else if rollup || lifecycle !== 'idle'}
								{#if isUnknown && rollupState !== 'unknown'}{standbyLabel}{/if}
								<RollupIcon class={cn('size-4 shrink-0', rollupIconColor)} aria-hidden="true" />
								{rollupLabel}
							{:else}
								<CircleDotIcon class="text-status-neutral size-4 shrink-0" aria-hidden="true" />
								{m["hud.idle"]()}
							{/if}
						</span>
					</div>

					{#if lifecycle === 'offline'}
						{#if streamingLastSeen}
							<p class="text-muted-foreground text-xs" data-testid="hud-last-seen">{m["hud.lastSeen"]()} {streamingLastSeen}</p>
						{/if}
					{:else if rollup && healthReason}
						<p class="text-status-warning text-xs" data-testid="stream-health-reason-detail">{healthReason.detail}</p>
					{/if}
				</div>

				<!-- 2. Bond constellation: mounted ONLY while live (never implies an idle bond) -->
				{#if isLive}
					<div class="mx-auto w-full max-w-[16rem]" data-testid="hud-constellation">
						<BondConstellation links={hud.links} live={isSending} frozen={isEink} />
					</div>
				{/if}

				<!-- 3. Subsystem 2×2 tile grid: process / SRT / frames / bond (dl semantics kept) -->
				{#if lifecycle !== 'offline' && rollup}
					<dl class="grid grid-cols-2 gap-2 text-xs" data-testid="stream-health-rollup">
						{@render rollupTile(
							'health-process',
							m["hud.healthProcess"](),
							rollup.process.alive === true ? 'ok' : rollup.process.alive === false ? 'bad' : 'unknown',
							m["hud.healthRunning"](),
							m["hud.healthNotRunning"](),
							m["hud.healthUnknown"](),
							CircleCheckIcon,
							CircleXIcon,
						)}
						{@render rollupTile(
							'health-srt',
							m["hud.healthSrt"](),
							rollup.srt.reconnecting === false ? 'ok' : rollup.srt.reconnecting === true ? 'bad' : 'unknown',
							m["hud.healthStable"](),
							m["hud.healthReconnecting"](),
							m["hud.healthUnknown"](),
							null,
							TriangleAlertIcon,
						)}
						{@render rollupTile(
							'health-frames',
							m["hud.healthFrames"](),
							rollup.frames.advancing === true ? 'ok' : rollup.frames.advancing === false ? 'bad' : 'unknown',
							m["hud.healthAdvancing"](),
							m["hud.healthStalled"](),
							m["hud.healthUnknown"](),
							null,
							TriangleAlertIcon,
						)}
						<div class="bg-secondary/40 flex flex-col gap-1 rounded-lg p-2.5" data-testid="health-bond">
							<dt class="text-muted-foreground text-[0.7rem] font-medium">{m["hud.healthBond"]()}</dt>
							<dd
								class={cn(
									'font-mono font-medium tabular-nums',
									!rollup.bond.activity_unknown && rollup.bond.activeLinks < rollup.bond.linkCount && 'text-status-warning',
								)}
							>
								{rollup.bond.activity_unknown ? m["hud.healthUnknown"]() : `${rollup.bond.activeLinks}/${rollup.bond.linkCount}`}
							</dd>
						</div>
					</dl>
				{:else if lifecycle !== 'offline'}
					<p class="text-muted-foreground/70 text-xs" data-testid="stream-health-rollup-empty">{m["hud.noData"]()}</p>
				{/if}

				<!-- 4. Bitrate: the measured headline, then the engine's target beneath it. -->
				<div
					class={cn('flex items-center justify-between gap-3 border-b py-2', bitrateDimmed && 'opacity-50')}
					data-testid="hud-bitrate-row"
					data-measured={isBitrateMeasured ? 'true' : undefined}
				>
					<span class="text-muted-foreground flex items-center gap-2">
						{#if bitrateDimmed}<ClockIcon class="size-3.5" aria-hidden="true" />{/if}
						{bitrateHeading}
					</span>
					<span class="font-mono tabular-nums">
						{bitrateText}
					</span>
				</div>
				<p class="text-muted-foreground/70 py-2 text-xs" data-testid="hud-bitrate-source-hint">
					{bitrateHint}
				</p>

				{#if showTargetQualifier}
					<div class="flex items-center justify-between gap-3 border-b py-2" data-testid="hud-bitrate-target-row">
						<span class="text-muted-foreground flex items-center gap-2">
							<InfoIcon class="size-3.5 shrink-0" aria-hidden="true" />
							{m["hud.bitrateTarget"]()}
						</span>
						<span class="font-mono tabular-nums">{bitrateTargetText}</span>
					</div>
				{/if}

				<!-- The configured ceiling, shown ONLY once the engine has proved it is
				     encoding below it. The sheet has room for the explanation the compact
				     strip can only hint at. -->
				{#if bitrateBelowLimit}
					<div class="flex items-center justify-between gap-3 border-b py-2" data-testid="hud-bitrate-limit-row">
						<span class="text-muted-foreground flex items-center gap-2">
							<InfoIcon class="size-3.5 shrink-0" aria-hidden="true" />
							{m["hud.bitrateLimit"]()}
						</span>
						<span class="font-mono tabular-nums">{bitrateLimitText}</span>
					</div>
					<p class="text-muted-foreground/70 py-2 text-xs" data-testid="hud-bitrate-below-limit-hint">
						{m["hud.bitrateBelowLimitHint"]()}
					</p>
				{/if}
			</section>

			<!-- Network links -->
			<section class="flex flex-col gap-1">
				<h3 class="text-muted-foreground mb-1 text-xs font-medium">{m["hud.network"]()}</h3>
				{#if hud.links.length === 0}
					<p class="text-muted-foreground/70 py-2 text-sm">{m["hud.noData"]()}</p>
				{:else}
					{#each hud.links as link (link.linkIndex)}
						<div class={cn('flex items-center justify-between gap-3 border-b py-2', link.isStale && 'opacity-50')}>
							<span class="flex min-w-0 items-center gap-2.5">
								<span class="size-2.5 shrink-0 rounded-full" style:background-color={linkColor(link)} style:opacity={link.isConnected ? '1' : '0.4'}></span>
								{#if link.type === 'wifi'}
									<WifiIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
								{:else if link.type === 'ethernet'}
									<EthernetPortIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
								{:else}
									<RadioTowerIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
								{/if}
								<span class="min-w-0 font-medium" style:overflow-wrap="anywhere">{link.label}</span>
							</span>
							<span class="flex shrink-0 items-center gap-3">
								<Badge variant="speed" kbps={link.throughputKbps} stale={link.isStale} />
								{#if link.type !== 'ethernet'}
									{#if link.signal != null}
										<span class="font-mono text-xs tabular-nums" style:color={linkColor(link)}>
											{Math.round(link.signal)}%
										</span>
									{/if}
									{@render miniBars(link)}
								{/if}
							</span>
						</div>
					{/each}
				{/if}
			</section>

			<!-- Sensors: collapsed to ONE inline mono line (temp · voltage · current) -->
			<section class={cn('flex flex-col gap-1', hud.isSensorsStale && 'opacity-50')}>
				<h3 class="text-muted-foreground mb-1 flex items-center gap-2 text-xs font-medium">
					{m["hud.sensors"]()}
					{#if hud.isSensorsStale}<ClockIcon class="size-3.5" aria-hidden="true" />{/if}
				</h3>
				<div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-2 font-mono text-sm tabular-nums" data-testid="hud-sensors-line">
					<span class="inline-flex items-center gap-1.5" title={m["hud.temperature"]()}>
						<ThermometerIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
						{hud.temperature != null ? formatTemp(loc)(hud.temperature) : '—'}
					</span>
					<span class="text-muted-foreground/40" aria-hidden="true">·</span>
					<span class="inline-flex items-center gap-1.5" title={m["hud.voltage"]()}>
						<ZapIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
						{hud.voltage != null ? formatVoltage(loc)(hud.voltage) : '—'}
					</span>
					<span class="text-muted-foreground/40" aria-hidden="true">·</span>
					<span class="inline-flex items-center gap-1.5" title={m["hud.current"]()}>
						<ActivityIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
						{hud.current != null ? formatCurrent(loc)(hud.current) : '—'}
					</span>
				</div>
				{#if lastSeen(hud.lastUpdatedAt.sensors)}
					<p class="text-muted-foreground/70 mt-1 text-xs">{m["hud.lastUpdated"]()} {lastSeen(hud.lastUpdatedAt.sensors)}</p>
				{/if}
			</section>
		</div>
	</Sheet.Content>
</Sheet.Root>
