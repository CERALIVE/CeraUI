<script lang="ts">
let { origin, onClose }: { origin: string; onClose: () => void } = $props();
</script>

<div data-testid="devices-subpage-stub" data-origin={origin}>
	<button type="button" data-testid="devices-subpage-close" onclick={onClose}>close</button>
</div>
