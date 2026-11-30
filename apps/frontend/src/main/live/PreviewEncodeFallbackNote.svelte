<!--
  PreviewEncodeFallbackNote.svelte: the hardware-preview fallback, kept in view.

  The encoder switch and its full fallback band live in the preview settings
  popover (`PreviewEncodeControl`). A fallback is the one state an operator
  should see without opening it, so this note sits under the preview row: the
  fallback title and its reason, and nothing while there is no fallback. Its
  status region stays mounted on a capable board and starts empty, filling on
  the next task after the region mounts, so a fallback that is already there
  (even when the capability arrives later) is announced like one that arrives
  later.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { TriangleAlert } from '@lucide/svelte';

import { getCapabilities, getConfig, getStatus } from '$lib/rpc/subscriptions.svelte';

import { derivePreviewEncodeView } from './preview-encode-state';

const view = $derived(
	derivePreviewEncodeView(getCapabilities(), getStatus()?.preview_encoder_realized, getConfig()),
);

// A live region only announces changes, so it mounts empty and fills on the
// next task. The delay starts when the region itself mounts: capabilities can
// arrive after status, so the region may appear long after this component.
let announced = $state(false);

function announceAfterMount(_region: HTMLElement) {
	announced = false;
	const timer = setTimeout(() => {
		announced = true;
	});
	return () => clearTimeout(timer);
}
</script>

{#if view.visible}
	<div data-testid="preview-encode-fallback-note" role="status" {@attach announceAfterMount}>
		{#if announced && view.fallback}
			<p class="my-2 flex items-start gap-1.5 text-xs" data-code={view.fallback.code}>
				<TriangleAlert aria-hidden="true" class="text-status-warning mt-px size-3.5 shrink-0" />
				<span class="min-w-0">
					<span class="font-medium">{m["live.preview.encode.fallbackTitle"]()}.</span>
					<span class="text-muted-foreground">
						{view.fallback.code === 'property-failure'
							? m["live.preview.encode.fallbackPropertyFailure"]()
							: m["live.preview.encode.fallbackFactoryMissing"]()}
					</span>
				</span>
			</p>
		{/if}
	</div>
{/if}
