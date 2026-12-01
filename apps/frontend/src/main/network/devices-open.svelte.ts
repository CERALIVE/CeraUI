/**
 * Devices lives in Settings. Network's Devices card asks Settings to open it;
 * the request survives the navigation, because Settings may not be mounted yet. The origin decides where the page's Back leads.
 */
export type DevicesOrigin = "settings" | "network";

let requested = $state<DevicesOrigin | null>(null);

export function requestDevicesOpen(origin: DevicesOrigin): void {
	requested = origin;
}

export function consumeDevicesOpen(): DevicesOrigin | null {
	const origin = requested;
	if (origin === null) return null;
	requested = null;
	return origin;
}

/** Open Devices from another destination: ask Settings, then go there. */
export async function openDevicesFrom(
	origin: Exclude<DevicesOrigin, "settings">,
): Promise<void> {
	requestDevicesOpen(origin);
	const { navigateToDestination } = await import("$lib/stores/navigation-lazy");
	navigateToDestination("settings");
}
