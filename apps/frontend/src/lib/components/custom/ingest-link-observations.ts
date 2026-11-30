import type {
	LinkTelemetryMessage,
	NetifMessage,
	UplinkKind,
} from "@ceraui/rpc/schemas";
import type { LinkNames } from "$lib/helpers/link-names";
import type { getLiveUplinkEvidence } from "$lib/rpc/subscriptions.svelte";
import { sessionLinkKey } from "$lib/streaming/session-rollup";
import { type IngestLinkObservation, ingestLinkKey } from "./ingest-link-view";

interface Inventory {
	readonly names: LinkNames | undefined;
	readonly netif: NetifMessage | undefined;
}

type HealthEvidence = ReturnType<typeof getLiveUplinkEvidence>;
interface CurrentInventory extends Inventory {
	readonly health: HealthEvidence | undefined;
	readonly now: number;
	readonly connected: boolean;
}

export function createIngestLinkObservations() {
	const seenNames = new Map<string, Set<string>>();
	const firstKinds = new Map<string, UplinkKind | undefined>();
	const cellularLabels = new Map<string, string>();
	const senderAppearances = new Map<string, { link: number; at: number }>();
	return {
		observe(
			frame: LinkTelemetryMessage | null | undefined,
			inventory: CurrentInventory,
		) {
			return project(frame, inventory, true);
		},
		// Roster, health, clock and locale changes can update the current display.
		// Only observe() admits historical evidence.
		current(
			frame: LinkTelemetryMessage | null | undefined,
			inventory: CurrentInventory,
		) {
			return project(frame, inventory, false);
		},
	};

	function project(
		frame: LinkTelemetryMessage | null | undefined,
		{ connected, names, netif, health, now }: CurrentInventory,
		sample: boolean,
	): ReadonlyMap<string, IngestLinkObservation> {
		const observed = new Map<string, IngestLinkObservation>();
		const links = frame?.links ?? [];
		const received = health?.sender;
		for (const link of sample ? links : []) {
			const peers = seenNames.get(link.iface);
			const key = sessionLinkKey(link);
			// A withdrawn row with no id is this link in a gap, not a rival sender.
			const gap = link.verified_kind === null && !link.link_id;
			if (!gap && peers) peers.add(key);
			else if (!gap) seenNames.set(link.iface, new Set([key]));
			const appearance = JSON.stringify([link.iface, key]);
			if (received && senderAppearances.get(appearance)?.link !== received.link)
				senderAppearances.set(appearance, received);
		}
		for (const link of links) {
			const key = sessionLinkKey(link);
			const peers = [...(seenNames.get(link.iface) ?? [])];
			const competing = peers.some((peer) => {
				if (peer === key) return false;
				const kind = firstKinds.get(peer);
				return kind !== "cellular";
			});
			const fresh =
				connected &&
				!frame?.stale &&
				!link.stale &&
				link.identity_state !== "unmappable";
			const entry = netif?.[link.iface];
			const inventoryKind = names?.inventoryKind?.(link.iface);
			const cellular =
				entry?.dongle ||
				entry?.router_cellular ||
				entry?.usb_modem_net ||
				inventoryKind === "cellular";
			// The device says a proof it gave is gone: nothing older may stand in.
			const withdrawn = link.verified_kind === null;
			const wifiCurrent =
				!withdrawn &&
				fresh &&
				!competing &&
				!cellular &&
				inventoryKind === "wifi";
			if (sample && !firstKinds.has(key)) {
				const kind =
					!link.link_id || !fresh || competing
						? undefined
						: cellular
							? "cellular"
							: wifiCurrent
								? "wifi"
								: undefined;
				firstKinds.set(key, kind);
			}
			// The backend's adapter proof outranks the first-sight inventory guess.
			const kind = withdrawn
				? undefined
				: (link.verified_kind ?? firstKinds.get(key));
			if (
				sample &&
				kind === "cellular" &&
				fresh &&
				!competing &&
				inventoryKind === "cellular"
			) {
				const label = names?.label(link.iface, kind);
				if (label !== undefined) cellularLabels.set(key, label);
			}
			const healthRow = health?.health?.find(
				({ iface }) => iface === link.iface,
			);
			const delivered = health?.deliveries?.get(link.iface);
			const sender = senderAppearances.get(JSON.stringify([link.iface, key]));
			const ethernetCurrent =
				!withdrawn &&
				fresh &&
				!!link.link_id &&
				!competing &&
				!!entry?.ip &&
				entry.enabled &&
				links.filter(({ iface }) => iface === link.iface).length === 1 &&
				!cellular &&
				inventoryKind !== "wifi" &&
				healthRow?.kind === "ethernet" &&
				healthRow.state !== "down" &&
				healthRow.reason !== "definitive_loss" &&
				healthRow.staleAt > now &&
				delivered !== undefined &&
				sender !== undefined &&
				sender.link === received?.link &&
				delivered.at > sender.at;
			observed.set(ingestLinkKey(link), {
				kind,
				wifiCurrent,
				ethernetCurrent,
				competing,
				withdrawn,
				cellularLabel: cellularLabels.get(key),
			});
		}
		return observed;
	}
}
