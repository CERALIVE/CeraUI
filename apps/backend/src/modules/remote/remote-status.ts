function omitIncarnation(value: unknown): unknown {
	if (
		typeof value !== "object" ||
		value === null ||
		!("incarnation" in value)
	) {
		return value;
	}
	const { incarnation: _incarnation, ...legacy } = value;
	return legacy;
}

/** Keep unmodified frames by reference so their serialized bytes stay intact. */
export function projectRemoteWifiFrame(payload: unknown): unknown {
	if (typeof payload !== "object" || payload === null) return payload;
	let projected = payload;
	if ("adapter_mode" in payload) {
		const mode = omitIncarnation(payload.adapter_mode);
		if (mode !== payload.adapter_mode) {
			projected = { ...projected, adapter_mode: mode };
		}
	}
	if (
		"hotspot" in payload &&
		typeof payload.hotspot === "object" &&
		payload.hotspot !== null &&
		"config" in payload.hotspot
	) {
		const config = omitIncarnation(payload.hotspot.config);
		if (config !== payload.hotspot.config) {
			projected = {
				...projected,
				hotspot: { ...payload.hotspot, config },
			};
		}
	}
	return projected;
}

/** Only the internal pairing seed is withheld from authenticated remote config. */
export function projectRemoteConfig(payload: unknown): unknown {
	if (typeof payload !== "object" || payload === null) return payload;
	if (!("pairing_secret" in payload)) return payload;
	const config = { ...payload };
	Reflect.deleteProperty(config, "pairing_secret");
	return config;
}

function omitLocalWifiStatus(value: unknown): unknown {
	if (typeof value !== "object" || value === null || !("leaving" in value)) {
		return omitIncarnation(value);
	}
	const { leaving: _leaving, ...status } = value;
	return omitIncarnation(status);
}

function omitLocalLinkEvidence(link: unknown): unknown {
	if (
		typeof link !== "object" ||
		link === null ||
		(!("verified_kind" in link) &&
			!("wifi_incarnation" in link) &&
			!("summary_kind" in link))
	) {
		return link;
	}
	const remote = { ...link };
	Reflect.deleteProperty(remote, "verified_kind");
	Reflect.deleteProperty(remote, "wifi_incarnation");
	Reflect.deleteProperty(remote, "summary_kind");
	return remote;
}

/** The adapter-proven link class is local evidence, like the radio witnesses. */
function omitLocalLinkClass(payload: object): object {
	if (
		!("linkTelemetry" in payload) ||
		typeof payload.linkTelemetry !== "object" ||
		payload.linkTelemetry === null ||
		!("links" in payload.linkTelemetry) ||
		!Array.isArray(payload.linkTelemetry.links)
	) {
		return payload;
	}
	const { links } = payload.linkTelemetry;
	const remote = links.map(omitLocalLinkEvidence);
	if (
		!("wifi_proof_required" in payload.linkTelemetry) &&
		remote.every((link, i) => link === links[i])
	)
		return payload;
	const linkTelemetry = { ...payload.linkTelemetry, links: remote };
	Reflect.deleteProperty(linkTelemetry, "wifi_proof_required");
	return {
		...payload,
		linkTelemetry,
	};
}

/** The USB tree names sockets and products, so it stays on the local UI. */
function omitLocalUsb(payload: object): object {
	if (!("usb_devices" in payload) && !("usb_events" in payload)) return payload;
	const remote = { ...payload };
	Reflect.deleteProperty(remote, "usb_devices");
	Reflect.deleteProperty(remote, "usb_events");
	return remote;
}

/** Radio history contains USB events and other local modems' activity. */
function omitLocalRadio(payload: object): object {
	if (
		!("modems" in payload) ||
		typeof payload.modems !== "object" ||
		payload.modems === null ||
		Array.isArray(payload.modems)
	)
		return payload;
	let modems: Record<string, unknown> | undefined;
	for (const [id, row] of Object.entries(payload.modems)) {
		if (typeof row !== "object" || row === null || !("radio_health" in row))
			continue;
		modems ??= { ...payload.modems };
		const { radio_health: _radio, ...remote } = row;
		modems[id] = remote;
	}
	return modems ? { ...payload, modems } : payload;
}

/** Remote status retains credentials and omits local radio presentation witnesses. */
export function projectRemoteStatus(payload: unknown): unknown {
	if (typeof payload !== "object" || payload === null) return payload;
	payload = omitLocalRadio(omitLocalUsb(omitLocalLinkClass(payload)));
	if (
		typeof payload !== "object" ||
		payload === null ||
		!("wifi" in payload) ||
		typeof payload.wifi !== "object" ||
		payload.wifi === null
	) {
		return payload;
	}

	return {
		...payload,
		wifi: Array.isArray(payload.wifi)
			? payload.wifi.map(omitLocalWifiStatus)
			: Object.fromEntries(
					Object.entries(payload.wifi).map(([id, iface]) => [
						id,
						omitLocalWifiStatus(iface),
					]),
				),
	};
}
