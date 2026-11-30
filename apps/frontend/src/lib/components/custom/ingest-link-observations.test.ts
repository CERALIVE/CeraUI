import type { LinkTelemetryMessage, UplinkKind } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";

import type { LinkNames } from "$lib/helpers/link-names";
import { createIngestLinkObservations } from "./ingest-link-observations";
import { projectIngestLinks } from "./ingest-link-view";

const frame = (verified?: UplinkKind | null): LinkTelemetryMessage => ({
	links: [
		{
			conn_id: "0",
			link_id: "lnk_a",
			iface: "wlan1",
			rtt_ms: 40,
			nak_count: 0,
			weight_percent: 100,
			stale: false,
			...(verified === undefined ? {} : { verified_kind: verified }),
		},
	],
});
const inventory = {
	names: undefined,
	netif: undefined,
	health: undefined,
	now: 1,
	connected: true,
};

describe("ingest link observations", () => {
	it("shows a page opened during a proof gap the same unknown link", () => {
		const names: LinkNames = {
			label: () => "Current adapter",
			inventoryKind: () => "wifi",
			correlation: () => undefined,
		};
		const live = frame(null);
		const observed = createIngestLinkObservations().observe(live, {
			...inventory,
			names,
		});
		const row = projectIngestLinks(live.links, [], names, observed)[0];
		expect(row?.kind).toBeUndefined();
		expect(row?.label).toBe("Link · wlan1");
		expect(row?.observedLabel).toBeUndefined();
		expect(row?.interfaceInDetails).toBe(false);
	});

	it.each(["wifi", "cellular"] as const)(
		"shows a link whose %s proof was withdrawn as unknown, not as today's inventory",
		(current) => {
			const observations = createIngestLinkObservations();
			const names: LinkNames = {
				label: () => "Current adapter",
				inventoryKind: () => current,
				correlation: () => undefined,
			};
			const row = (verified?: UplinkKind | null) => {
				const live = frame(verified);
				const observed = observations.observe(live, { ...inventory, names });
				return projectIngestLinks(live.links, [], names, observed)[0];
			};
			// First sight has an inventory guess, then the backend proves the class.
			row();
			expect(row("ethernet")?.kind).toBe("ethernet");
			const withdrawn = row(null);
			expect(withdrawn?.kind).toBeUndefined();
			expect(withdrawn?.label).not.toBe("Current adapter");
			expect(withdrawn?.observedLabel).toBeUndefined();
		},
	);

	it.each([
		["its proof withdrawn", null],
		["no proof at all, as during a link reload", undefined],
	] as const)(
		"keeps the adapter name after a row with no link id and %s",
		(_gap, verified) => {
			const observations = createIngestLinkObservations();
			const names: LinkNames = {
				label: () => "Wi-Fi · Home",
				inventoryKind: () => "wifi",
				correlation: () => undefined,
			};
			const shown = (live: LinkTelemetryMessage) => {
				const observed = observations.observe(live, { ...inventory, names });
				return projectIngestLinks(live.links, [], names, observed)[0]?.label;
			};
			const gap = frame(verified);
			delete gap.links[0]?.link_id;

			expect(shown(frame("wifi"))).toBe("Wi-Fi · Home");
			expect(shown(gap)).toBe("Link · wlan1");
			expect(shown(frame("wifi"))).toBe("Wi-Fi · Home");
		},
	);

	it("uses the backend-verified class and drops it as soon as the proof does", () => {
		const observations = createIngestLinkObservations();
		const kind = (verified?: UplinkKind) =>
			observations.observe(frame(verified), inventory).get("lnk_a")?.kind;
		// No inventory evidence: without a verified class the link is unknown.
		expect(kind()).toBeUndefined();
		expect(kind("wifi")).toBe("wifi");
		expect(kind()).toBeUndefined();
		expect(kind("wifi")).toBe("wifi");
		expect(
			observations.current(frame("cellular"), inventory).get("lnk_a")?.kind,
		).toBe("cellular");
	});
});
