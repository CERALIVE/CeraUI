<script lang="ts">
/**
 * PreviewDisclosure — the local-preview `<details>` and its canvas.
 *
 * Extracted from IdleCockpit so BOTH cockpits can mount it. The engine attaches
 * its MSE publisher during an active session (wave2 todo 14e), but the only
 * surface that rendered this lived in IdleCockpit, which LiveView unmounts the
 * moment a stream starts — so mid-stream preview shipped with no UI at all.
 *
 * Exactly one instance is on screen at a time (LiveView renders one cockpit), so
 * there is never a second PreviewCanvas competing for the preview socket.
 *
 * Open state (Live screen contract): the operator's last choice, stored under
 * `ceraui.live.previewOpen`, wins; without one the disclosure is open from 768 px
 * up and closed below. The default is read once, at first render, so a resize
 * never flips it, and only the operator's own toggle is stored. Opening it only
 * reveals the surface: `PreviewCanvas` stays off (no engine dial) until its own
 * toggle is pressed.
 *
 * The summary is the card's one "Preview" heading, so the canvas inside runs
 * untitled: its row is just the toggle. `PreviewEncodeNotice` hangs
 * off this host rather than off the canvas: it only reads status, with no
 * involvement in the socket, the token mint or the delivery-tier ladder. It says
 * in that row which encoder the running preview uses, or why it fell back,
 * and renders nothing at all unless the board published `preview_hw_capability`.
 * The switch that chooses the encoder is in Settings (`PreviewEncodeSetting`).
 *
 * While it is open and the cockpit hands in a `placement`, `LayoutDesigner` is
 * drawn over the picture so the second input can be placed on it. The open
 * state is published in `previewDisclosure` for the layout controls.
 */
import { m } from '@ceraui/i18n/svelte';
import type { CompositionConfig } from '@ceraui/rpc/schemas';
import { ChevronDown } from '@lucide/svelte';

import PreviewCanvas from '$lib/components/preview/PreviewCanvas.svelte';

import LayoutDesigner from './LayoutDesigner.svelte';
import PreviewEncodeNotice from './PreviewEncodeNotice.svelte';
import { previewDisclosure } from './previewDisclosureState.svelte';

interface Props {
	/** Marks the mid-stream mount so tests and CSS can tell the two apart. */
	streaming?: boolean;
	/** The saved composition to place, when the engine can place it freely. */
	placement?: CompositionConfig | undefined;
}

const { streaming = false, placement = undefined }: Props = $props();

const OPEN_KEY = 'ceraui.live.previewOpen';
const OPEN_BY_DEFAULT_QUERY = '(min-width: 768px)';

function initialOpen(): boolean {
	const stored = localStorage.getItem(OPEN_KEY);
	if (stored === 'true' || stored === 'false') return stored === 'true';
	return typeof window.matchMedia === 'function' && window.matchMedia(OPEN_BY_DEFAULT_QUERY).matches;
}

const startOpen = initialOpen();
let open = $state(startOpen);
previewDisclosure.open = startOpen;
// The browser also fires `toggle` for the state the element rendered with; only
// a change from the last known state is the operator's choice.
let lastOpen = startOpen;

function handleToggle(event: Event & { currentTarget: HTMLDetailsElement }) {
	const next = event.currentTarget.open;
	previewDisclosure.open = next;
	if (next === lastOpen) return;
	lastOpen = next;
	localStorage.setItem(OPEN_KEY, String(next));
}
</script>

<details
	bind:open
	class="group bg-card rounded-xl border"
	data-streaming={streaming ? 'true' : 'false'}
	data-testid="preview-disclosure"
	ontoggle={handleToggle}
>
	<summary
		class="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-base font-semibold select-none [&::-webkit-details-marker]:hidden"
	>
		<span class="flex items-center gap-2">
			{m["live.modes.preview"]()}
			{#if !open}
				<PreviewEncodeNotice summary />
			{/if}
		</span>
		<ChevronDown
			aria-hidden="true"
			class="text-muted-foreground size-4 shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none"
		/>
	</summary>
	<!-- pt-2: the row's compact touch overlays stop 8 px below the summary. -->
	<div class="px-4 pt-2 pb-4">
		<PreviewCanvas
			compact
			{notice}
			hostActive={open}
			recoverOnReturn={!streaming}
			overlay={open && placement !== undefined ? designer : undefined}
			titled={false}
		/>
	</div>
</details>

{#snippet notice()}
	<PreviewEncodeNotice />
{/snippet}

{#snippet designer(picture: { width: number; height: number })}
	{#if placement !== undefined}
		<LayoutDesigner
			composition={placement}
			pictureHeight={picture.height}
			pictureWidth={picture.width}
		/>
	{/if}
{/snippet}
