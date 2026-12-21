<!--
  EncoderDialogShapeApplyStub.svelte: stand-in for EncoderDialog whose Save hands
  LiveView a live Vertical Apply with a bitrate change, so its save handler runs
  for real.
-->
<script lang="ts">
let {
	open = $bindable(false),
	config: _config = $bindable(),
	onSave,
}: {
	open?: boolean;
	config?: unknown;
	onSave?: (value: {
		bitrate: number;
		pictureShape: 'vertical';
		applyNow: true;
	}) => void;
} = $props();
</script>

{#if open}
	<button
		data-testid="encoder-save"
		onclick={() => onSave?.({ bitrate: 5500, pictureShape: 'vertical', applyNow: true })}
		type="button">Save</button
	>
{/if}
