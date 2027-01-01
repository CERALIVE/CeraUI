import { m } from "@ceraui/i18n/svelte";

import type { DevicesSummary } from "./devices-model";

export function deviceSummary(
	{ devices, hubs, ports }: DevicesSummary,
	mapped: boolean,
): string {
	if (!devices && !hubs) return m["network.devices.summary.none"]();
	const sentences: string[] = [];
	if (devices)
		sentences.push(m["network.devices.summary.devices"]({ count: devices }));
	if (hubs) sentences.push(m["network.devices.summary.hubs"]({ count: hubs }));
	if (mapped && ports)
		sentences.push(m["network.devices.summary.ports"]({ count: ports }));
	return sentences.join(" ");
}
