<!--
  UpdateCellularSection.svelte — what the device may download over a metered
  cellular uplink (Todo 41).

  Two pessimistic download toggles (packages; system images and kernels), and —
  only while the orchestrator is holding one — the pending system-image download with
  its real size and a one-time "Download over cellular now". The approval is for
  exactly the candidate the device named (`pendingCellular.id`); the dialog's
  surface grants it and starts the download in one step, so the button never
  means "some time later".

  The device asks whenever no connection is KNOWN to be unmetered: a
  cellular-only link, a connected link of unknown cost, or an inventory it could
  not read (early oracle F5). The pending band therefore says "metered or of
  unknown cost", never that only a cellular connection exists.

  System image checks always run over cellular. The system toggle authorizes OS
  bundle and kernel downloads without asking; when off, each candidate requires
  the explicit one-time approval above. The backend retains download consent
  separately from an older CeraUI's check-only preference after rollback.
-->
<script lang="ts">
import { formatBytes } from '@ceraui/i18n/formatters';
import { getLocale, m } from '@ceraui/i18n/svelte';
import type { UpdateDetails, UpdateSettings } from '@ceraui/rpc/schemas';
import { Download, TriangleAlert } from '@lucide/svelte';

import CollapsibleSection from '$lib/components/custom/CollapsibleSection.svelte';
import { Button } from '$lib/components/ui/button';
import { Switch } from '$lib/components/ui/switch';

interface Props {
	settings: UpdateSettings;
	system: boolean;
	saving: boolean;
	pending: UpdateDetails['pendingCellular'] | undefined;
	approving: boolean;
	onSave: (patch: Partial<UpdateSettings>) => Promise<boolean>;
	onApprove: (id: string) => void;
}

let { settings, system, saving, pending, approving, onSave, onApprove }: Props = $props();

const locale = $derived(getLocale());
</script>

<section aria-labelledby="updates-cellular-heading" class="space-y-2.5" data-testid="updates-cellular">
	<h3 class="sr-only" id="updates-cellular-heading">{m['settings.updates.cellular.title']()}</h3>

	{#if system && pending}
		<div
			class="border-status-warning/40 bg-status-warning/10 space-y-3 rounded-lg border px-4 py-3"
			data-pending-id={pending.id}
			data-testid="update-cellular-pending"
			role="status"
		>
			<div class="flex items-start gap-2.5">
				<TriangleAlert aria-hidden="true" class="text-status-warning mt-0.5 size-4 shrink-0" />
				<div class="min-w-0 space-y-1">
					<p class="text-sm font-medium">{m['settings.updates.cellular.pendingTitle']()}</p>
					<p class="text-muted-foreground text-sm" data-testid="update-cellular-pending-body">
						{m['settings.updates.cellular.pendingBodyMetered']({
							version: pending.id,
							size: formatBytes(locale)(pending.sizeBytes),
						})}
					</p>
				</div>
			</div>
			<Button
				aria-busy={approving}
				class="w-full gap-2"
				data-testid="update-cellular-approve"
				disabled={approving}
				onclick={() => onApprove(pending.id)}
			>
				<Download class="size-4" />
				{approving ? m['network.os.applying']() : m['settings.updates.cellular.approve']()}
			</Button>
		</div>
	{/if}

	<CollapsibleSection
		bodyId="update-cellular-body"
		title={m['settings.updates.cellular.title']()}
		toggleTestid="update-cellular-toggle"
	>
	<div class="divide-border divide-y">
		<div class="flex items-center justify-between gap-4 px-4 py-3">
			<p class="min-w-0 text-sm font-medium">{m['settings.updates.cellular.packages']()}</p>
			<Switch
				aria-label={m['settings.updates.cellular.packages']()}
				bind:checked={
					() => settings.allowPackagesOverCellular,
					(next) => void onSave({ allowPackagesOverCellular: next })
				}
				data-testid="update-cellular-packages"
				disabled={saving}
			/>
		</div>
		{#if system}
			<div class="flex items-center justify-between gap-4 px-4 py-3">
				<div class="min-w-0">
					<p class="text-sm font-medium">{m['settings.updates.cellular.system']()}</p>
					<p class="text-muted-foreground mt-0.5 text-xs" id="update-cellular-hint">{m['settings.updates.cellular.systemHint']()}</p>
				</div>
				<Switch
					aria-describedby="update-cellular-hint"
					aria-label={m['settings.updates.cellular.system']()}
					bind:checked={
						() => settings.allowSystemOverCellular,
						(next) => void onSave({ allowSystemOverCellular: next })
					}
					data-testid="update-cellular-system"
					disabled={saving}
				/>
			</div>
		{/if}
	</div>
	</CollapsibleSection>
</section>
