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
	contentClass="sm:max-w-2xl"
	description={m['network.devices.lede']()}
	icon={Usb}
	title={m['network.devices.title']()}
>
	<DevicesPage wire={getStatus()?.usb_devices} />
</AppDialog>
