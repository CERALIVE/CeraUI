<!--
  Session targets, when reported, are authoritative: two available legs make a
  switchable pair, including one capture plus one synthetic fallback. An empty
  roster must not fall back to discovery. Without the contract, retain the legacy
  two-capture gate and identity-aware re-enumeration behavior. Discovery's virtual
  rows never become live targets. The active row is an affirmation, not a button, but
  for one case: the camera that covers for a layout's missing main camera also has
  Switch, which swaps the two and keeps the layout.
  Presentational only; onSwitch is LiveView's existing switch-input handler.
-->
<script lang="ts">
import { m, resolveMessageKey } from '@ceraui/i18n/svelte';
import type {
	ActiveEncode,
	CaptureStreamSource,
	ConfigMessage,
	DeviceKind,
	SessionSwitchTarget,
	SourcesMessage,
} from '@ceraui/rpc/schemas';
import { Cable, Check, Radio, RefreshCw, Repeat, Usb, Video } from '@lucide/svelte';
import { getContext } from 'svelte';

import SimpleAlertDialog from '$lib/components/custom/simple-alert-dialog.svelte';
import { Button, buttonVariants } from '$lib/components/ui/button';
import * as Card from '$lib/components/ui/card';
import { CAMERA_MATCH, deriveMatchAction, type MatchAction } from '$lib/streaming/capture-failover';
import {
	canOfferLiveSourceSwitch,
	deriveLiveSourceState,
} from '$lib/streaming/live-source-state';
import { liveSwitchRows } from '$lib/streaming/live-switch-rows';

interface Props {
	switchTargets?: readonly SessionSwitchTarget[] | undefined;
	/** The unified `sources` broadcast — capture rows are filtered out of it here. */
	sources?: SourcesMessage | undefined;
	/** Active-config truth — `config.source` names the selected source id. */
	config?: ConfigMessage | undefined;
	/** Engine `active_encode` — its `active_input` is the running capture leg. */
	activeEncode?: ActiveEncode | null | undefined;
	/** Engine `active_input` — the capture source the engine is currently running. */
	activeInput?: string | undefined;
	/** The capture source with an in-flight live switch (optimistic latch). */
	switchingInput?: string | undefined;
	/** The camera on air whose Switch swaps a waiting layout, as long as the device offers it. */
	layoutSwapInput?: string | undefined;
	/** That Switch is shown but inert: this browser's live change is still running. */
	layoutSwapHeld?: boolean;
	/** While a layout waits: the sources with Switch, false for one that the device still checks. */
	layoutSwitch?: Readonly<Record<string, boolean>> | null | undefined;
	/** Dispatch a live input switch (LiveView's handleSwitchInput). */
	onSwitch?: (id: string) => void;
	/** Adopt the backup camera's mode as the stream settings, after the operator confirms. */
	onMatchCamera?: (action: MatchAction) => void;
	/**
	 * LiveCockpit's active-source-lost verdict — the SAME boolean that renders the
	 * lost-source alert. It opens the render gate on its own because a running id
	 * that resolves to no row is the one moment the operator most needs this card,
	 * and the capture-origin test below cannot pass in exactly that state.
	 */
	sourceLost?: boolean;
}

const {
	sources,
	config,
	activeEncode,
	activeInput,
	switchingInput,
	layoutSwapInput = undefined,
	layoutSwapHeld = false,
	layoutSwitch = undefined,
	onSwitch,
	onMatchCamera = undefined,
	sourceLost = false,
	switchTargets,
}: Props = $props();

// Every capture-origin source, in broadcast order (mirrors SourceSection's filter).
const captureSources = $derived(
	(sources?.sources ?? []).filter(
		(s): s is CaptureStreamSource => s.origin === 'capture',
	),
);

const sessionTargets = $derived(switchTargets ?? activeEncode?.switch_targets);
const rosterState = $derived(sessionTargets === undefined ? 'unknown' : sessionTargets.length === 0 ? 'empty' : undefined);
const rows = $derived(sessionTargets === undefined ? captureSources : liveSwitchRows(sessionTargets, sources?.sources ?? []));

// The running source, resolved by the SAME rule that decides the lost banner —
// including the identity-aware lookup that follows a node path retired by a
// mid-stream re-enumeration onto its successor row.
const runningSource = $derived(
	deriveLiveSourceState({
		activeInput: activeEncode?.active_input ?? activeInput,
		switchTargets: sessionTargets,
		captureState: activeEncode?.capture?.state,
		configSource: config?.source,
		sources: sources?.sources,
		isStreaming: true,
		summaryMode: false,
	}).runningSource,
);

// Capture failover: the engine names the leg it is actually encoding and whether
// it is repeating frames (retimed) or scaling (rescaled) to keep the operator's
// settings. Both facts are read off the engine's own capture block — never
// inferred from the row's reported mode — so the indicator and the offer cannot
// disagree with what the stream is doing.
const captureActiveSource = $derived(activeEncode?.capture?.active_source);
const retimedInputId = $derived(
	captureActiveSource?.retimed === true ? captureActiveSource.input_id : undefined,
);
const currentMatch = getContext<(() => MatchAction | undefined) | undefined>(CAMERA_MATCH);
const matchAction = $derived(currentMatch ? currentMatch() : deriveMatchAction(activeEncode?.capture));

// The dialog's own button is filled, and outline names no text colour to replace its white.
const matchButtonClasses = buttonVariants({ variant: 'outline', size: 'sm', class: 'text-foreground' });

/** Why Match or a Switch has to wait. */
const HELD_REASON_ID = 'match-camera-reason';
const isUnknown = (id: string) => layoutSwitch?.[id] === false;
const heldReason = $derived.by(() => {
	if (matchAction?.held || (layoutSwapHeld && layoutSwapInput !== undefined))
		return m["network.os.applying"]();
	return rows.some(({ id }) => isUnknown(id)) ? m["network.devices.checkingTitle"]() : undefined;
});

const showCard = $derived(
	sessionTargets === undefined
		? canOfferLiveSourceSwitch(runningSource, captureSources.length, sourceLost)
		: layoutSwapInput !== undefined || new Set(sessionTargets.map((target) => target.input_id)).size >= 2,
);

// The row that IS the running source. `runningSource.id` (not the raw `activeInput`
// prop) is the identity-aware answer: after a mid-stream re-enumeration the engine
// still reports the node path it opened at start, and only the resolved row carries
// the id the list actually renders. `activeInput` remains the fallback for the state
// the resolver cannot answer — a running id that resolves to no row at all — where
// nothing matches anyway and every row keeps its Switch button.
const activeSourceId = $derived(sessionTargets === undefined
	? runningSource?.id ?? activeInput
	: activeEncode?.active_input ?? activeInput);

// Capture kind → coarse device family (drives icon + badge) — mirrors SourceSection.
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

// i18n dotted-key resolver (mirrors SourceSection) — no store dep, safe passthrough.
const t = resolveMessageKey;
// The SPECIFIC pipeline/profile label — mirrors SourceSection so the same device
// reads identically ("UVC H.264", "MJPEG", "Cam Link") whether idle or streaming,
// never the coarse "USB" collapse. `kindFamily` above still drives only the icon.
function kindLabel(kind: DeviceKind): string {
	return t(`live.inputPicker.groups.${kind}`);
}
// Hardware-encode UVC accent, mirroring SourceSection's kind badge.
function kindBadgeClass(kind: DeviceKind): string {
	return kind === 'uvc_h264' || kind === 'uvc_h265'
		? 'bg-primary/10 text-primary'
		: 'bg-muted text-muted-foreground';
}
</script>

{#snippet switchButton(id: string, displayName: string, lost = false, held = false)}
	<Button
		class={held ? 'cursor-not-allowed opacity-50' : undefined}
		aria-describedby={held ? HELD_REASON_ID : undefined}
		aria-disabled={held ? 'true' : undefined}
		aria-label={`${m["live.inputPicker.switch"]()} \u2013 ${displayName}`}
		data-switch-input={id}
		disabled={id === switchingInput || lost}
		onclick={held ? undefined : () => onSwitch?.(id)}
		size="sm"
		variant="default"
	>
		{#if id === switchingInput}
			{m["live.inputPicker.switching"]()}
		{:else}
			{m["live.inputPicker.switch"]()}
		{/if}
	</Button>
{/snippet}

{#if showCard}
	<Card.Root data-testid="live-source-switch">
		<Card.Content class="space-y-3 p-4 sm:p-5">
			<div class="flex items-center gap-1.5">
				<RefreshCw aria-hidden={true} class="text-primary size-4 shrink-0" />
				<span class="text-sm font-semibold">{m["live.summary.switchTitle"]()}</span>
				{#if heldReason}
					<!-- On this line, so that nothing below it moves. -->
					<span
						class="text-muted-foreground ms-auto text-xs"
						data-testid="match-camera-reason"
						id={HELD_REASON_ID}
					>
						{heldReason}
					</span>
				{/if}
			</div>

			<ul class="space-y-2">
				{#each rows as source (source.id)}
					{const displayName = $derived('labelKey' in source && source.labelKey ? `${t(source.labelKey)} · ${source.displayName}` : source.displayName)}
					{const RowIcon = $derived(KIND_ICON[kindFamily(source.kind)])}
					{const isActive = $derived(source.id === activeSourceId)}
					{const sourceMode = $derived('mode' in source ? source.mode : undefined)}
					<!-- A running source that VANISHED gets no lime affirmation — the lost
					     banner is up and the operator is being told to leave this row. -->
					{const affirmActive = $derived(isActive && source.lost !== true)}
					<li
						class="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 {isActive
							? 'border-primary/40 bg-primary/5 flex-wrap'
							: 'border-border'}"
						data-source-switch-row={source.id}
						data-active={isActive}
					>
						<!-- On a phone the kind, the mode and Switch leave no space for the name, so
						     the first two go below it. -->
						{const labelsBelow = $derived(
							!isActive && sourceMode !== undefined ? 'max-sm:shrink max-sm:flex-wrap max-sm:gap-y-1.5' : '',
						)}
						<span class="flex min-w-0 items-center gap-2.5 {labelsBelow}">
							<span class="flex max-w-full min-w-0 items-center gap-2.5">
								<RowIcon
									aria-hidden={true}
									class="size-4 shrink-0 {isActive ? 'text-primary' : 'text-muted-foreground'}"
								/>
								<span class="truncate text-sm font-medium" title={displayName}>{displayName}</span>
							</span>
							<span class="flex shrink-0 items-center gap-2.5 {labelsBelow}">
								<span
									class="{kindBadgeClass(source.kind)} shrink-0 rounded px-1.5 py-0.5 text-xs font-medium"
									data-source-kind={source.kind}
								>
									{kindLabel(source.kind)}
								</span>
								{#if sourceMode !== undefined}
									<span
										class="bg-muted text-muted-foreground shrink-0 rounded px-1.5 py-0.5 font-mono text-xs"
										data-testid={`source-mode-chip-${source.id}`}
									>
										{sourceMode}
									</span>
								{/if}
							</span>
						</span>

						<!-- The running row states what it IS. Switching to the source already
						     on air is otherwise a no-op dressed as a control. Same affirmation
						     SourceSection uses for the selected row (lime Check + label), so one
						     visual language covers both surfaces. It MAY carry two actions: the
						     failover match, which changes the SETTINGS, not the source on air,
						     and the swap of a waiting layout, which changes whose layout it is. -->
						{#if affirmActive}
							<span class="ms-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
								{#if retimedInputId === source.id}
									<span
										class="text-status-warning inline-flex items-center gap-1 text-xs font-medium"
										data-testid="source-retimed-indicator"
									>
										<Repeat aria-hidden={true} class="size-3.5" />
										{m["live.capture.repeatingFrames"]()}
									</span>
								{/if}
								<span
									class="text-primary inline-flex items-center gap-1 text-xs font-semibold"
									data-testid={`source-selected-${source.id}`}
								>
									<Check aria-hidden={true} class="size-4" />
									{m["live.inputPicker.active"]()}
								</span>
								{#if matchAction !== undefined && matchAction.inputId === source.id}
									{const action = $derived(matchAction)}
									{#key `${action.mode}:${action.temporaryOutputFor}`}
										<span data-testid="match-camera-action">
											<SimpleAlertDialog
												buttonClasses={matchButtonClasses}
												buttonText={m["live.capture.matchCamera"]({ mode: action.mode })}
												confirmButtonText={m["live.capture.matchConfirmAction"]()}
												heldBy={action.held ? HELD_REASON_ID : undefined}
												onconfirm={() => onMatchCamera?.(action)}
											>
												{#snippet dialogTitle()}
													{m["live.capture.matchConfirmTitle"]()}
												{/snippet}
												{#snippet description()}
													{#if action.temporaryOutputFor}
														<span class="block">{m["live.capture.matchCamera"]({ mode: action.mode })}</span>
														{m["live.encoder.applyChoice.now"]()}
													{:else}
														{m["live.capture.matchConfirmBody"]({ mode: action.mode })}
													{/if}
												{/snippet}
											</SimpleAlertDialog>
										</span>
									{/key}
								{/if}
								{#if source.id === layoutSwapInput}
									{@render switchButton(source.id, displayName, false, layoutSwapHeld || isUnknown(source.id))}
								{/if}
							</span>
						{:else if !layoutSwitch || source.id in layoutSwitch}
							{@render switchButton(source.id, displayName, source.lost, isUnknown(source.id))}
						{/if}
					</li>
				{/each}
			</ul>
		</Card.Content>
	</Card.Root>
{/if}

{#if rosterState && (activeEncode || activeInput)}
	<p class="text-muted-foreground text-sm" role="status" data-testid="live-switch-roster-state" data-state={rosterState}>
		{rosterState === 'unknown' ? m["live.summary.switchUnknown"]() : m["live.summary.switchEmpty"]()}
	</p>
{/if}
