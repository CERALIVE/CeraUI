<script lang="ts">
import { m } from '@ceraui/i18n/svelte';
import { Usb } from '@lucide/svelte';

import AppDialog from '$lib/components/dialogs/AppDialog.svelte';
import { getStatus } from '$lib/rpc/subscriptions.svelte';

import DevicesPage from '../network/DevicesPage.svelte';

let { open = $bindable(false) }: { open?: boolean } = $props();
</script>

<AppDialog
	bind:open
	contentClass="sm:max-w-2xl [&_[data-app-dialog-header]_button]:size-11 [&_[data-app-dialog-footer]_button]:min-h-11"
	description={m['network.devices.lede']()}
	icon={Usb}
	title={m['network.devices.title']()}
>
	<DevicesPage wire={getStatus()?.usb_devices} events={getStatus()?.usb_events} />
</AppDialog>
