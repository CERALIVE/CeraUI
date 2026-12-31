<!--
  SystemSection.svelte — the system image half of the Updates dialog (Todo 41).

  Presentational: the dialog owns the device reads and the actions, this section
  renders them. Rendered only on an image whose capability file declares the OS
  agent (`updateCapabilityView().system`); on every other image the legacy notice
  says why it is absent instead.

  Three facts are kept apart on purpose: what the board is RUNNING (the stamped
  release version), what is STAGED for the next restart, and what the channel
  OFFERS but has not been staged yet. "Applies after restart" is a property of
  the orchestrator's live phase, never inferred from a staged receipt alone — a
  receipt also exists while the new slot is being verified after the restart it
  waited for.

  Unknown is never rendered as a fact (C-M3). Details the device could not
  answer (`details` undefined) are "unavailable"; a `null` running version means
  the device could not ESTABLISH it, which is not proof the image carries none;
  and "no newer image" is said only when the dialog saw that check complete
  with nothing offered on the link it is reading over (`nothingNewer`, from
  the surface's `osNothingNewer`): the candidate lives in the device's memory
  and a restart loses it while the clock survives (round-3 review C, C3-2).
  Otherwise whether a newer image exists is an open question.
-->
<script lang="ts">
import { formatBytes, formatPercent } from '@ceraui/i18n/formatters';
import { getLocale, m, resolveMessageKey } from '@ceraui/i18n/svelte';
import type {
	UpdateDetails,
	UpdateOrchestratorWireState,
	UpdateSettings,
} from '@ceraui/rpc/schemas';

import Badge from '$lib/components/custom/Badge.svelte';
import { Button } from '$lib/components/ui/button';
import { Progress } from '$lib/components/ui/progress';
import { createDeadlineClock } from '$lib/updates/deadline-clock.svelte';
import { systemImagePhase } from '$lib/updates/update-dialog-view';
import {
	appliesAfterRestart,
	checkScheduleLines,
	etaMinutes,
	formatUpdateTime,
	phaseLabelKey,
	progressPercent,
} from '$lib/updates/update-view';

interface Props {
	wire: UpdateOrchestratorWireState | undefined;
	details: UpdateDetails | undefined;
	channel: UpdateSettings['channel'] | undefined;
	checking: boolean;
	installing: boolean;
	autoEnabled?: boolean;
	/** Positive evidence that the latest OS check found no newer image. */
	nothingNewer?: boolean;
	onInstall: () => void;
}

let {
	wire,
	details,
	channel,
	checking,
	installing,
	autoEnabled = true,
	nothingNewer = false,
	onInstall,
}: Props = $props();

const locale = $derived(getLocale());
const os = $derived(details?.os);
const activation = $derived(systemImagePhase(wire));
const staging = $derived(activation === 'os-staging');
const percent = $derived(staging ? progressPercent(wire) : undefined);
const eta = $derived(staging ? etaMinutes(wire?.progress?.etaSeconds) : undefined);
const lastChecked = $derived(formatUpdateTime(details?.checks.os.lastSuccessAt, locale));
const scheduleClock = createDeadlineClock(() =>
	autoEnabled && !details?.checks.os.deferred ? details?.checks.os.nextAttemptAt : null,
);
const scheduleLines = $derived(checkScheduleLines(details?.checks.os, { autoEnabled, checking, now: scheduleClock.now }));
// Only a candidate the channel offered and the orchestrator is holding can be
// installed by hand; anywhere else the device would refuse the request.
const installable = $derived(activation === 'os-available' && os?.candidate != null);
</script>

<section aria-labelledby="updates-system-heading" class="space-y-2 border-t pt-4" data-testid="updates-system">
	<div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
		<h3 class="font-semibold" id="updates-system-heading">{m['settings.updates.system.title']()}</h3>
		<div class="text-muted-foreground flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
			<fieldset
				aria-label={m['settings.updates.system.current']()}
				class="min-w-0 text-end"
				data-testid="update-system-current"
			>
				{#if os?.bootedVersion}
					<span class="font-mono break-all" dir="ltr">{os.bootedVersion}</span>
				{:else if details === undefined}
					<span class="text-muted-foreground text-xs" data-testid="update-system-version-unavailable">
						{m['settings.updates.system.versionUnavailable']()}
					</span>
				{:else}
					<span class="text-muted-foreground text-xs" data-testid="update-system-version-unknown">
						{m['settings.updates.system.versionUnknown']()}
					</span>
				{/if}
			</fieldset>
			{#if channel}
				<fieldset aria-label={m['settings.updates.channel.title']()} data-testid="update-system-channel">
					{channel === 'beta' ? m['settings.updates.channel.beta']() : m['settings.updates.channel.stable']()}
				</fieldset>
			{/if}
		</div>
	</div>
	{#if activation}
		<dl class="text-sm">
			<div
				class="flex items-start justify-between gap-4"
				data-phase={activation}
				data-testid="update-system-status"
			>
				<dt class="text-muted-foreground shrink-0">{m['settings.updates.system.status']()}</dt>
				<dd class="min-w-0 flex-1 space-y-2">
					<span class="flex flex-wrap items-center justify-end gap-2">
						<span>{resolveMessageKey(phaseLabelKey(activation))}</span>
						{#if appliesAfterRestart(activation)}
							<Badge
								data-testid="update-system-applies-after-restart"
								label={m['settings.updates.system.appliesAfterRestart']()}
								variant="info"
							/>
						{/if}
					</span>
					{#if percent !== undefined}
						<Progress aria-labelledby="updates-system-heading" value={percent} />
						<span class="text-muted-foreground flex justify-between text-xs tabular-nums">
							<span>{formatPercent(locale)(percent)}</span>
							{#if eta !== undefined}
								<span>{m['settings.updates.eta']({ minutes: eta })}</span>
							{/if}
						</span>
					{/if}
				</dd>
			</div>
		</dl>
	{/if}

	<div class="space-y-1 text-sm" aria-live="polite">
		{#if os?.staged}
			<p data-testid="update-system-staged">
				{m['settings.updates.system.staged']({ version: os.staged.version })}
			</p>
		{/if}
		{#if os?.candidate}
			<p data-testid="update-system-candidate">
				{m['settings.updates.system.available']({
					version: os.candidate.version,
					size: formatBytes(locale)(os.candidate.sizeBytes),
				})}
			</p>
		{:else if os?.channelUnpublished}
			<p class="text-muted-foreground" data-testid="update-system-channel-empty">
				{m['settings.updates.system.channelEmpty']()}
			</p>
		{:else if !os?.staged && nothingNewer}
			<p class="text-muted-foreground" data-testid="update-system-no-candidate">
				{m['settings.updates.system.noCandidate']()}
			</p>
		{:else if !os?.staged}
			<p class="text-muted-foreground" data-testid="update-system-candidate-unknown">
				{m['settings.updates.system.candidateUnknown']()}
			</p>
		{/if}
		{#if lastChecked}
			<p class="text-muted-foreground text-xs">{m['settings.updates.lastCompleted']({ time: lastChecked })}</p>
		{/if}
		{#each scheduleLines as line (line.key)}
			<p class="text-muted-foreground text-xs" data-testid="update-system-schedule">
				{resolveMessageKey(line.key, { time: formatUpdateTime(line.values.time, locale) })}
				{#if line.key === 'settings.updates.lastAttemptFailed' && details?.checks.os.lastFailureReason === 'signature_invalid'}
					{m['settings.updates.signatureInvalid']()}
				{/if}
			</p>
		{/each}
	</div>

	{#if installable}
		<Button
			aria-busy={installing}
			class="w-full gap-2"
			data-testid="update-system-install"
			disabled={installing}
			onclick={onInstall}
		>
			{installing ? m['network.os.applying']() : m['settings.updates.system.installNow']()}
		</Button>
	{/if}
</section>
