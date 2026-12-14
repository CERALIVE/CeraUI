<!--
  PreviewEncodeSetting.svelte: the hardware-preview-encoder switch, a row of the
  Settings → Streaming group.

  It writes the PERSISTED request (`streaming.setConfig({ previewEncode })`). The
  engine fixes the preview encoder when it builds a session's graph, so the
  choice applies to the next stream, which is why it is a setting and not a Live
  control. What a running session actually uses is shown on Live by
  `live/PreviewEncodeNotice.svelte`. Absent unless the board published the
  capability: a greyed switch would send an operator hunting for what enables it.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { PreviewEncodeMode } from '@ceraui/rpc/schemas';
import { Cpu } from '@lucide/svelte';

import AsyncSwitch from '$lib/components/custom/async-switch.svelte';
import { isOperationPending, osCommand } from '$lib/rpc/async-operation.svelte';
import { rpc } from '$lib/rpc/client';
import { RPC_CALL_TIMEOUT_MS } from '$lib/rpc/rpc-timeouts';
import { getCapabilities, getConfig } from '$lib/rpc/subscriptions.svelte';

import { derivePreviewEncodeView } from '../live/preview-encode-state';

const view = $derived(derivePreviewEncodeView(getCapabilities(), undefined, getConfig()));

/**
 * Reject on a refused write so `AsyncSwitch` reverts: the switch must never show
 * a preference the device did not actually persist.
 */
async function requestMode(hardware: boolean): Promise<void> {
	const previewEncode: PreviewEncodeMode = hardware ? 'hardware' : 'software';
	let applied = false;
	await osCommand({
		key: 'preview-encode',
		target: previewEncode,
		// The store's default lapses before the call does, which would unlock the
		// switch for a second write while the first is still out.
		pendingTtlMs: RPC_CALL_TIMEOUT_MS + 5_000,
		rpc: () => rpc.streaming.setConfig({ previewEncode }),
		classify: (result) => {
			applied = result.success && result.applied?.previewEncode === previewEncode;
			return { ok: applied };
		},
		confirmOnResolve: true,
		failMessage: () => m["notifications.saveFailed"](),
	});
	if (!applied) throw new Error('preview_encode_not_applied');
}
</script>

{#if view.visible}
	<div
		class="flex w-full items-center gap-4 px-4 py-3.5"
		data-testid="preview-encode-control"
		data-touch-region
	>
		<span class="bg-secondary text-foreground grid size-9 shrink-0 place-items-center rounded-lg">
			<Cpu class="size-[18px]" />
		</span>
		<span class="text-slot">
			<span class="block text-sm font-semibold">{m["live.preview.encode.label"]()}</span>
			<span class="text-muted-foreground block text-xs">{m["live.preview.encode.description"]()}</span>
			<span class="text-muted-foreground block text-xs" data-testid="preview-encode-helper"
				>{m["live.preview.encode.helper"]()}</span
			>
		</span>
		<span class="shrink-0">
			<!-- Leaving Settings unmounts the switch and its own lock; the operation
			     store keeps it disabled if the operator returns before the reply. -->
			<AsyncSwitch
				aria-label={m["live.preview.encode.label"]()}
				checked={view.requested === 'hardware'}
				data-testid="preview-encode-switch"
				disabled={isOperationPending('preview-encode')}
				onCheckedChange={requestMode}
			/>
		</span>
	</div>
{/if}
