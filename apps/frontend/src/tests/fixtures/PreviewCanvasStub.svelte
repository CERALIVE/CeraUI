<!--
  PreviewCanvasStub.svelte: PreviewCanvas without the preview socket.

  Renders only the host's `actions` (the preview settings), so a page-level test
  can reach controls the host puts in the preview row without dialling a preview.
-->
<script lang="ts">
import type { Snippet } from 'svelte';

const { actions = undefined }: { actions?: Snippet } = $props();
</script>

{@render actions?.()}
