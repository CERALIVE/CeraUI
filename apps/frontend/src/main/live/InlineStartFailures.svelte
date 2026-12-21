<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { MediaQuery } from 'svelte/reactivity';
import { Toaster } from '$lib/components/ui/sonner';
import { DESKTOP_CHROME_QUERY } from '$lib/layout';
import { failureInteractions, failureLayout } from './start-failure-toast';

const desktop = new MediaQuery(DESKTOP_CHROME_QUERY);
const id = $props.id();
const interactions = failureInteractions(id);
const layout = $derived(!desktop.current ? $failureLayout : undefined);
const inline = $derived(layout?.inline);
$effect(() => {
	return layout?.mount(id);
});
</script>

{#if layout}
	<div class="failures" data-testid={$inline === id ? 'inline-start-failure' : undefined} data-touch-region>
		<!-- A display label, not a second matching KeyboardEvent.code chord.
		     The layout routes Alt+T here only when the floating list is empty. -->
		<Toaster
			{id}
			{...interactions}
			hotkey={['Alt+T']}
			containerAriaLabel={m['notifications.panel.title']()}
			closeButtonAriaLabel={m['notifications.panel.dismiss']()}
			expand
			visibleToasts={Infinity}
			swipeDirections={['left', 'right']}
		/>
	</div>
{/if}

<style>
	.failures:not(:has([data-sonner-toast])) {
		display: contents;
	}
	.failures :global([data-sonner-toaster]),
	.failures :global([data-sonner-toaster] [data-sonner-toast]) {
		position: static;
		width: 100%;
		height: auto;
		max-height: none;
		z-index: auto;
		transform: none;
		touch-action: pan-y;
		--refusal-height: none;
	}
	.failures :global([data-sonner-toaster] [data-sonner-toast])::before,
	.failures :global([data-sonner-toaster] [data-sonner-toast])::after {
		content: none;
	}
	.failures :global([data-sonner-toaster] [data-sonner-toast]) {
		margin-block-start: 0.5rem;
		flex-wrap: wrap;
		gap: 0.5rem;
	}
	.failures :global([data-sonner-toast] [data-close-button]) {
		position: static;
		transform: none;
		min-width: calc(var(--spacing) * 11);
		min-height: calc(var(--spacing) * 11);
		order: 1;
	}
	.failures :global([data-button]) {
		min-height: calc(var(--spacing) * 11);
	}
</style>
