<!--
  Settings › Devices. Holds what the page needs from the box (the USB tree and
  the event list) so DevicesPage itself stays a pure view.
-->
<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { tick } from 'svelte';
import { getStatus } from '$lib/rpc/subscriptions.svelte';
import DevicesPage from '../network/DevicesPage.svelte';
import type { DevicesOrigin } from '../network/devices-open.svelte';

interface Props {
	origin: DevicesOrigin;
	/** Closes the page; `toIndex` false when Back leaves Settings. */
	onClose: (toIndex?: boolean) => void;
}

const { origin, onClose }: Props = $props();

async function go(destination: 'network'): Promise<void> {
	onClose(false);
	const { navigateToDestination } = await import('$lib/stores/navigation-lazy');
	navigateToDestination(destination);
	// Changing destination by tab leaves focus on the tab; from here it would
	// fall to the page body, so it moves to the main region the skip link uses.
	await tick();
	document.getElementById('main-content')?.focus({ preventScroll: true });
}

// Back returns to where the page was opened from: Network's Devices card
// leads back there, the Settings row back to Settings.
const backLabel = $derived(origin === 'network' ? m['navigation.network']() : m['navigation.settings']());

function back(): void {
	if (origin === 'settings') onClose();
	else void go(origin);
}
</script>

<DevicesPage
	wire={getStatus()?.usb_devices}
	events={getStatus()?.usb_events}
	{backLabel}
	onBack={back}
	onOpenNetwork={() => void go('network')}
/>
