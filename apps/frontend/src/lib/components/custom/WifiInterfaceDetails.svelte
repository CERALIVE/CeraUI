<script lang="ts">
import { m } from '@ceraui/i18n/svelte';

const { ifname }: { readonly ifname: string } = $props();
</script>

<details class="text-muted-foreground text-xs" data-testid="wifi-interface-details">
	<summary class="min-h-[var(--touch-target-min)] cursor-pointer content-center">
		{m["network.status.details"]()}
	</summary>
	<p class="pb-1 wrap-anywhere">
		{m["networking.labels.interface"]()} <bdi class="font-mono">{ifname}</bdi>
	</p>
</details>
