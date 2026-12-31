<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import type { Snippet } from 'svelte';

const { ifname, device, children }: {
	readonly ifname: string;
	readonly device?: string;
	readonly children?: Snippet;
} = $props();
</script>

<details class="text-muted-foreground text-xs" data-testid="wifi-interface-details" data-device={device}>
	<summary class="min-h-[var(--touch-target-min)] cursor-pointer content-center" data-testid={device !== undefined ? 'wifi-details-toggle' : undefined} data-device={device}>
		{m["network.status.details"]()}
	</summary>
	<p class="pb-1 wrap-anywhere">
		{m["networking.labels.interface"]()} <bdi class="font-mono">{ifname}</bdi>
	</p>
	{@render children?.()}
</details>
