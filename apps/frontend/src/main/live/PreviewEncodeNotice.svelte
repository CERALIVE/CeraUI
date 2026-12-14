<!--
  PreviewEncodeNotice.svelte: which encoder the running preview uses.

  Read-only, in the preview row beside the toggle. The switch that chooses the encoder is a
  saved setting for the next stream, so it lives in Settings
  (`settings/PreviewEncodeSetting.svelte`); this reads only what the engine
  REALIZED, never the request. With no session there is nothing to report and it
  draws nothing.

  A fallback replaces the plain line with a warning that says why. Its status
  region stays mounted on a capable board and starts empty, filling on the next
  task after the region mounts, so a fallback that is already there (even when
  the capability arrives later) is announced like one that arrives later. The
  plain line sits outside the region: a normal start is not worth announcing.
  The warning takes a line of its own under the toggle; the empty region takes no
  room in the row.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { TriangleAlert } from '@lucide/svelte';

import { getCapabilities, getConfig, getStatus } from '$lib/rpc/subscriptions.svelte';

import { derivePreviewEncodeView } from './preview-encode-state';

const { summary = false }: { summary?: boolean } = $props();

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

{#if summary}
	{#if view.visible && view.fallback}
		<span data-testid="preview-encode-warning">
			<TriangleAlert aria-hidden="true" class="text-status-warning size-4" />
			<span class="sr-only">{m["live.preview.encode.fallbackTitle"]()}</span>
		</span>
	{/if}
{:else if view.visible}
	<div
		class={announced && view.fallback ? 'order-last w-full' : 'sr-only'}
		data-testid="preview-encode-fallback-region"
		role="status"
		{@attach announceAfterMount}
	>
		{#if announced && view.fallback}
			<div
				class="flex items-start gap-1.5 text-xs"
				data-code={view.fallback.code}
				data-testid="preview-encode-fallback"
			>
				<TriangleAlert aria-hidden="true" class="text-status-warning mt-px size-3.5 shrink-0" />
				<div class="min-w-0">
					<p class="font-medium">{m["live.preview.encode.fallbackTitle"]()}</p>
					<p class="text-muted-foreground" data-testid="preview-encode-fallback-message">
						{view.fallback.code === 'property-failure'
							? m["live.preview.encode.fallbackPropertyFailure"]()
							: m["live.preview.encode.fallbackFactoryMissing"]()}
					</p>
					{#if view.fallback.code === 'property-failure'}
						<p class="text-muted-foreground">
							{m["live.preview.encode.fallbackPropertyLabel"]()}:
							<code class="font-mono" data-testid="preview-encode-fallback-property"
								>{view.fallback.property}</code
							>
						</p>
					{/if}
				</div>
			</div>
		{/if}
	</div>
	{#if view.active && !view.fallback}
		<p
			class="text-muted-foreground text-xs"
			data-mode={view.active.mode}
			data-testid="preview-encode-active"
		>
			{view.active.mode === 'hardware'
				? m["live.preview.encode.hardware"]()
				: m["live.preview.encode.software"]()}
		</p>
	{/if}
{/if}
