<script lang="ts">
import { formatBytes, formatPercent } from '@ceraui/i18n/formatters';
import { getLocale, m, resolveMessageKey } from '@ceraui/i18n/svelte';
import type { UpdateDetails, UpdateOrchestratorWireState } from '@ceraui/rpc/schemas';

import ViewLogsAction from '$lib/components/custom/ViewLogsAction.svelte';
import { Button } from '$lib/components/ui/button';
import { Progress } from '$lib/components/ui/progress';
import type { LogMoment } from '$lib/device-logs/view-logs';
import { kernelInstallable, kernelReasonKey, kernelUpdatePhase } from '$lib/updates/kernel-update-view';
import { etaMinutes, phaseLabelKey, progressPercent } from '$lib/updates/update-view';

interface Props {
	wire: UpdateOrchestratorWireState | undefined;
	kernel: UpdateDetails['kernel'];
	ready: boolean;
	installing: boolean;
	onInstall: () => void;
}

let { wire, kernel, ready, installing, onInstall }: Props = $props();

const locale = $derived(getLocale());
const phase = $derived(kernelUpdatePhase(wire, kernel));
const recordPhase = $derived(kernelUpdatePhase(undefined, kernel));
const working = $derived(phase === 'kernel-downloading' || phase === 'kernel-staging');
const installable = $derived(ready && kernelInstallable(wire, kernel));
const version = $derived(working
	? kernel?.candidate?.version ?? (recordPhase === phase ? kernel?.version : undefined)
	: kernel?.version ?? kernel?.candidate?.version);
const percent = $derived(working && wire?.phase === phase ? progressPercent(wire) : undefined);
const eta = $derived(percent !== undefined ? etaMinutes(wire?.progress?.etaSeconds) : undefined);
const reason = $derived(wire && wire.phase === phase
	? wire.failure_reason ?? (recordPhase === phase ? kernel?.reason : null)
	: kernel?.reason);
const showReason = $derived(reason != null || phase === 'kernel-rolled-back' || phase === 'kernel-failed');
const reasonMoment = $derived.by((): LogMoment => {
	const id = kernel?.rollbackAttemptId;
	if (phase !== 'kernel-rolled-back' || recordPhase !== phase || id === undefined) return 'unknown';
	// Live state can advance before the details reply catches up.
	if (wire?.phase === phase && wire.rollbackAttemptId !== id) return 'unknown';
	return { event: { family: 'update', code: 'update_kernel_rolled_back', id } };
});
</script>

<section
	aria-labelledby="updates-kernel-heading"
	class="space-y-2 border-t pt-4"
	data-phase={phase ?? 'unknown'}
	data-testid="updates-kernel"
>
	<div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
		<h3 class="font-semibold" id="updates-kernel-heading">{m['settings.updates.kernel.title']()}</h3>
		<fieldset
			aria-label={m['settings.updates.system.current']()}
			class="text-muted-foreground min-w-0 text-sm"
			data-testid="update-kernel-current"
		>
			{#if kernel?.booted?.version}
				<span class="font-mono break-all" dir="ltr">{kernel.booted.version}</span>
			{:else}
				{m['settings.updates.system.versionUnknown']()}
			{/if}
		</fieldset>
	</div>
	<div class="space-y-1 text-sm">
		<fieldset aria-label={m['settings.updates.system.status']()} aria-live="polite" class="min-w-0 space-y-2">
			<p class={phase ? 'font-medium' : 'text-muted-foreground'} data-testid="update-kernel-status">
				{phase ? resolveMessageKey(phaseLabelKey(phase)) : m['settings.updates.kernel.unknown']()}
			</p>
			{#if phase === 'kernel-staged'}
				<p class="text-muted-foreground" data-testid="update-kernel-restart">
					{m['settings.updates.kernel.appliesAfterRestart']()}
				</p>
			{/if}
			{#if showReason}
				<p class="text-muted-foreground" data-testid="update-kernel-reason">
					{resolveMessageKey(kernelReasonKey(reason))}
				</p>
				<ViewLogsAction messageKey={kernelReasonKey(reason)} moment={reasonMoment} />
			{/if}
			{#if percent !== undefined}
				<div class="space-y-2">
					<Progress aria-labelledby="updates-kernel-heading" value={percent} />
					<span class="text-muted-foreground flex justify-between text-xs tabular-nums">
						<span>{formatPercent(locale)(percent)}</span>
						{#if eta !== undefined}
							<span>{m['settings.updates.eta']({ minutes: eta })}</span>
						{/if}
					</span>
				</div>
			{/if}
		</fieldset>
		{#if version}
			<dl class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
				<dt class="text-muted-foreground">{m['settings.updates.kernel.updateVersion']()}</dt>
				<dd class="min-w-0 break-all text-end font-mono text-xs" data-testid="update-kernel-version" dir="ltr">{version}</dd>
			</dl>
		{/if}
	</div>

	{#if kernel?.candidate}
		<p class="px-1 text-sm" data-testid="update-kernel-candidate">
			{m['settings.updates.system.available']({
				version: kernel.candidate.version,
				size: formatBytes(locale)(kernel.candidate.sizeBytes),
			})}
		</p>
	{/if}

	{#if kernel?.candidate || installing}
		<Button
			aria-busy={installing}
			class="h-auto w-full whitespace-normal py-2"
			data-testid="update-kernel-install"
			disabled={installing || !installable}
			onclick={onInstall}
			variant={installable ? 'default' : 'secondary'}
		>
			{installing ? m['network.os.applying']() : m['settings.updates.kernel.installNow']()}
		</Button>
	{/if}
</section>
