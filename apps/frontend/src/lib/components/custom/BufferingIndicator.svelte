<script lang="ts">
import { formatBytes } from "@ceraui/i18n/formatters";
import { getLocale, m } from "@ceraui/i18n/svelte";
import DatabaseBackupIcon from "@lucide/svelte/icons/database-backup";

import type { BufferingState } from "$lib/stores/buffering.svelte";
import { cn } from "$lib/utils";

let { state, detailed = false }: { state: BufferingState | null; detailed?: boolean } = $props();

const loc = $derived(getLocale());
const active = $derived(state?.active === true);
const spooled = $derived(
	state?.spooledBytes != null ? formatBytes(loc)(state.spooledBytes) : null,
);
const label = $derived(`${m["hud.buffering"]()} — ${m["hud.bufferingStoreForward"]()}`);
const ariaLabel = $derived(spooled ? `${label}, ${spooled}` : label);
</script>

{#if active && state}
	<span
		data-testid={detailed ? "buffering-detail" : "buffering-indicator"}
		role="status"
		aria-live={detailed ? "off" : undefined}
		aria-label={detailed ? undefined : ariaLabel}
		title={m["hud.bufferingHint"]()}
		class={cn(
			"bg-muted text-muted-foreground inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-1 text-[0.7rem] font-medium sm:gap-1.5 sm:px-2.5",
			detailed && "flex-wrap self-start",
		)}
	>
		<DatabaseBackupIcon class="size-3.5 shrink-0 motion-safe:animate-pulse" aria-hidden="true" />
		<!-- Below `lg` the strip has no room for the words beside the verdict and
		     the links: the icon and the amount show (below 360 px the icon alone), and
		     the accessible name keeps it all. -->
		<span class={cn("font-semibold", !detailed && "sr-only lg:not-sr-only")}>{m["hud.buffering"]()}</span>
		<span class={detailed ? undefined : "hidden lg:inline"}>· {m["hud.bufferingStoreForward"]()}</span>
		{#if spooled}
			<span class={cn("font-mono tabular-nums", !detailed && "hidden min-[360px]:inline")} data-testid="buffering-spooled">{spooled}</span>
		{/if}
	</span>
{/if}
