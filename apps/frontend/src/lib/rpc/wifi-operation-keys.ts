export const WIFI_HOTSPOT_OP_PREFIX = "hotspot";
export const WIFI_MODE_OP_PREFIX = "wifi-mode";

export function wifiHotspotOpKey(device: string, incarnation?: string): string {
	return `${WIFI_HOTSPOT_OP_PREFIX}:${device}${incarnation === undefined ? "" : `:${incarnation}`}`;
}

export function wifiModeOpKey(device: string, incarnation?: string): string {
	return `${WIFI_MODE_OP_PREFIX}:${device}${incarnation === undefined ? "" : `:${incarnation}`}`;
}

export function wifiHotspotConfigOpKey(
	device: string,
	incarnation?: string,
): string {
	return `hotspot-config:${device}${incarnation === undefined ? "" : `:${incarnation}`}`;
}
