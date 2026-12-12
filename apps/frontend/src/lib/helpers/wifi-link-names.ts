import { m } from "@ceraui/i18n/svelte";
import type { WifiInterface } from "@ceraui/rpc/schemas";

const LEGACY_NUMBER = /^wlan(\d+)$/;
const ENCODED_ADDRESS = /^wlx[0-9a-f]{8}([0-9a-f]{4})$/i;
const USB_PATH =
	/^wl(?:P\d+)?(?:p\d+)?(?:s\d+(?:f\d+)?)?(?:u\d+)+(?:c\d+)?(?:i\d+)?$/;
const numericNames = new Intl.Collator("en", { numeric: true });

type Label = { readonly ifname: string; readonly text: string };

function distinctLabels(labels: readonly Label[]): Map<string, string> {
	const counts = new Map<string, number>();
	for (const { text } of labels) counts.set(text, (counts.get(text) ?? 0) + 1);
	const occupied = new Set(counts.keys());
	const counters = new Map<string, number>();
	const distinct = new Map<string, string>();
	for (const { ifname, text } of labels) {
		if (counts.get(text) === 1) {
			distinct.set(ifname, text);
			continue;
		}
		let number = (counters.get(text) ?? 0) + 1;
		while (occupied.has(`${text} ${number}`)) number++;
		counters.set(text, number);
		const label = `${text} ${number}`;
		occupied.add(label);
		distinct.set(ifname, label);
	}
	return distinct;
}

export function wifiLinkNames(radios: readonly WifiInterface[]) {
	// Only this projection is sorted: the published roster remains in device order.
	const ordered = radios.toSorted(
		(a, b) =>
			numericNames.compare(a.ifname, b.ifname) ||
			(a.ifname < b.ifname ? -1 : Number(a.ifname > b.ifname)),
	);
	const reservedNumbers = new Set<number>();
	for (const { ifname } of ordered) {
		const legacy = LEGACY_NUMBER.exec(ifname);
		if (legacy) reservedNumbers.add(Number(legacy[1]) + 1);
	}
	const type = m["networking.types.wifi"]();
	const networks = new Map<string, number>();
	let next = 1;
	const named = ordered.map(({ ifname, usb, addressSuffix, available }) => {
		const legacy = LEGACY_NUMBER.exec(ifname);
		const encoded = ENCODED_ADDRESS.exec(ifname)?.[1]?.toLowerCase();
		const isUsb = usb ?? (encoded !== undefined || USB_PATH.test(ifname));
		const ssid = available?.find((network) => network.active)?.ssid;
		if (ssid) networks.set(ssid, (networks.get(ssid) ?? 0) + 1);
		if (legacy) {
			const hint = String(Number(legacy[1]) + 1);
			return { ifname, hint, text: `${type} ${hint}`, ssid };
		}
		if (isUsb) {
			const hint = encoded ?? addressSuffix ?? "USB";
			return { ifname, hint, text: `${type} (${hint})`, ssid };
		}
		while (reservedNumbers.has(next)) next++;
		const hint = String(next++);
		return { ifname, hint, text: `${type} ${hint}`, ssid };
	});
	return {
		radios: distinctLabels(named),
		links: distinctLabels(
			named.map(({ ifname, hint, text, ssid }) => {
				if (!ssid) return { ifname, text };
				const network = m["hud.linkName.wifiNetwork"]({ network: ssid });
				return {
					ifname,
					text: networks.get(ssid) === 1 ? network : `${network} (${hint})`,
				};
			}),
		),
	};
}
