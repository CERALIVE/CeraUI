<!--
  IdleCockpitRouteStub.svelte: stand-in for IdleCockpit that mirrors the encoder
  row's route outcome onto `data-encoder-route`, so a test can read the route
  line LiveView computes for the Output card.
-->
<script lang="ts">
import type { ConfigRow } from '$main/live/StreamSettingsCard.svelte';

let { configRows = [] }: { configRows?: ConfigRow[] } = $props();
const route = $derived(configRows.find((row) => row.section === 'encoder')?.route);
</script>

<div data-encoder-route={route?.outcome} data-testid="idle-cockpit"></div>
