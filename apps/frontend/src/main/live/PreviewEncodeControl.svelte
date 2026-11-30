<!--
  PreviewEncodeControl.svelte — the operator's hardware-preview-encoder switch.

  Mounted by PreviewDisclosure (the preview host) rather than by PreviewCanvas:
  the canvas owns the socket, the token mint and the delivery-tier ladder, and
  none of those are involved here. This control touches the PERSISTED config and
  the status channel only.

  It is a setting, not part of watching the preview, so it sits behind a small
  settings button in the preview's toggle row and opens as a popover. The button
  carries a warning dot while the engine reports a fallback, so the one state
  that needs attention is still visible with the popover closed. The active line
  appears only while a preview encoder is actually running.

  Three separate facts drive it, and the component's job is to keep them apart —
  see `preview-encode-state.ts` for the derivation and why each channel is the
  one it is. The switch writes `streaming.setConfig({ previewEncode })`, which
  the engine can only honour when the next session's graph is built, hence the
  "applies to the next stream" helper. The active line and the fallback band read
  the LIVE session's realized encoder, so an operator who asked for hardware and
  got software is told so, and told why.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { PreviewEncodeMode } from '@ceraui/rpc/schemas';
import { Cpu, Settings2, TriangleAlert } from '@lucide/svelte';

import AsyncSwitch from '$lib/components/custom/async-switch.svelte';
import { buttonVariants } from '$lib/components/ui/button';
import * as Popover from '$lib/components/ui/popover';
import { rpc } from '$lib/rpc/client';
import { getCapabilities, getConfig, getStatus } from '$lib/rpc/subscriptions.svelte';

import { derivePreviewEncodeView } from './preview-encode-state';


const view = $derived(
	derivePreviewEncodeView(getCapabilities(), getStatus()?.preview_encoder_realized, getConfig()),
);

const activeText = $derived(
	view.active === null
		? undefined
		: view.active.mode === 'hardware'
			? m["live.preview.encode.activeHardware"]({ element: view.active.element })
			: m["live.preview.encode.activeSoftware"]({ element: view.active.element }),
);

const fallbackMessage = $derived(
	view.fallback?.code === 'property-failure'
		? m["live.preview.encode.fallbackPropertyFailure"]()
		: m["live.preview.encode.fallbackFactoryMissing"](),
);

// Closing the popover unmounts the switch and its own pending lock, so the write
// in flight is tracked here, where the control stays mounted: a switch reopened
// before the reply stays disabled and cannot send a second write.
let writing = $state(false);

// The fallback is the one state worth noticing with the popover closed: the dot
// shows it, and the button's name says it.
const triggerLabel = $derived(
	view.fallback
		? `${m["live.preview.settings"]()}: ${m["live.preview.encode.fallbackTitle"]()}`
		: m["live.preview.settings"](),
);

/**
 * Reject on a refused write so `AsyncSwitch` reverts: the switch must never show
 * a preference the device did not actually persist.
 */
async function requestMode(hardware: boolean): Promise<void> {
	const previewEncode: PreviewEncodeMode = hardware ? 'hardware' : 'software';
	writing = true;
	try {
		const result = await rpc.streaming.setConfig({ previewEncode });
		if (!result?.success || result.applied?.previewEncode !== previewEncode) {
			throw new Error('preview_encode_not_applied');
		}
	} finally {
		writing = false;
	}
}
</script>

{#if view.visible}
	<Popover.Root>
		<Popover.Trigger
			aria-label={triggerLabel}
			class="{buttonVariants({ variant: 'ghost', size: 'icon-sm' })} text-muted-foreground relative"
			data-fallback={view.fallback ? 'true' : 'false'}
			data-testid="preview-settings"
			data-touch-target="hit-area"
			title={triggerLabel}
		>
			<Settings2 aria-hidden="true" />
			{#if view.fallback}
				<span
					aria-hidden="true"
					class="bg-status-warning ring-background absolute end-1 top-1 size-1.5 rounded-full ring-2"
					data-testid="preview-settings-attention"
				></span>
			{/if}
		</Popover.Trigger>
		<Popover.Content
			align="end"
			aria-label={m["live.preview.settings"]()}
			class="w-80 max-w-[calc(100vw-2rem)]"
			collisionPadding={16}
			role="dialog"
		>
			<div data-testid="preview-encode-control">
				<div class="flex items-center justify-between gap-3">
					<div class="min-w-0">
						<p class="flex items-center gap-1.5 text-sm font-medium">
							<Cpu aria-hidden="true" class="size-3.5 shrink-0" />
							{m["live.preview.encode.label"]()}
						</p>
						<p class="text-muted-foreground text-xs">{m["live.preview.encode.description"]()}</p>
						<p class="text-muted-foreground mt-0.5 text-xs" data-testid="preview-encode-helper">
							{m["live.preview.encode.helper"]()}
						</p>
					</div>
					<AsyncSwitch
						aria-label={m["live.preview.encode.label"]()}
						checked={view.requested === 'hardware'}
						data-testid="preview-encode-switch"
						disabled={writing}
						onCheckedChange={requestMode}
					/>
				</div>

				<!-- The divider is the requested-vs-realized seam: above it is what the
				     operator asked for, below it is what the engine is actually running.
				     Nothing is drawn below it while no preview encoder is running. -->
				{#if activeText !== undefined || view.fallback}
					<div class="mt-2.5 space-y-2 border-t pt-2.5">
						{#if activeText !== undefined}
							<p
								class="text-muted-foreground font-mono text-xs"
								data-mode={view.active?.mode}
								data-testid="preview-encode-active"
							>
								<span class="font-sans">{m["live.preview.encode.activeLabel"]()}:</span>
								{activeText}
							</p>
						{/if}

						{#if view.fallback}
							<div
								class="border-status-warning/40 bg-status-warning/10 space-y-1 rounded-md border px-2.5 py-2"
								data-code={view.fallback.code}
								data-testid="preview-encode-fallback"
								role="status"
							>
								<p class="flex items-center gap-1.5 text-xs font-medium">
									<TriangleAlert aria-hidden="true" class="text-status-warning size-3.5 shrink-0" />
									{m["live.preview.encode.fallbackTitle"]()}
								</p>
								<p class="text-muted-foreground text-xs" data-testid="preview-encode-fallback-message">
									{fallbackMessage}
								</p>
								{#if view.fallback.code === 'property-failure'}
									<p class="text-muted-foreground text-xs">
										{m["live.preview.encode.fallbackPropertyLabel"]()}:
										<code class="font-mono" data-testid="preview-encode-fallback-property"
											>{view.fallback.property}</code
										>
									</p>
								{/if}
							</div>
						{/if}
					</div>
				{/if}
			</div>
		</Popover.Content>
	</Popover.Root>
{/if}
