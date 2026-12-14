// @vitest-environment jsdom
/**
 * NetworkView — every device is listed once, with one bond switch.
 *
 * The reference mock carries two isolated (netns) router dongles: `dongle0` is
 * up with no host veth in the interface feed, and `dongle1` is still acquiring,
 * so the backend unions its `dg1h` veth into `netif` with the `dongle` marker.
 * Both have a Cellular row. Before the listing rule read that marker, `dongle1`
 * also rendered under Ethernet with a second switch, and `dongle0`'s note sent
 * the operator to an Ethernet row that did not exist.
 */
import {
	type Modem,
	type NetifMessage,
	wifiInterfaceSchema,
} from "@ceraui/rpc/schemas";
import { render, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import { reactiveWifiStatus } from "../tests/fixtures/reactive-subscriptions.svelte";
import NetworkView from "./NetworkView.svelte";

const MODEMS: Record<string, Modem> = {
	"1000": {
		ifname: "dg0h",
		name: "dongle0",
		slot_label: "dongle0",
		device_class: "router-ethernet",
		availability_reason: "router_managed",
		network_type: { supported: [], active: null },
	} as Modem,
	"1001": {
		ifname: "dg1h",
		name: "dongle1",
		slot_label: "dongle1",
		device_class: "router-ethernet",
		availability_reason: "dongle_acquiring",
		network_type: { supported: [], active: null },
	} as Modem,
};

const NETIF: NetifMessage = {
	eth0: { tp: 0, enabled: true, ip: "192.168.1.100" },
	dg1h: { tp: 0, enabled: false, dongle: { slot: 1, state: "acquiring" } },
};
let netif = NETIF;

afterEach(() => {
	reactiveWifiStatus.value = {};
	netif = NETIF;
});

vi.mock("$lib/rpc/client", () => ({
	rpc: { network: { configure: vi.fn() } },
}));
vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("$lib/rpc/wifi-adapter-modes.svelte", () => ({
	getDisplayedWifiModeOpKey: () => "wifi-mode:0",
	getWifiAdapterModeEntry: () => undefined,
	refreshWifiAdapterModes: () => Promise.resolve(),
}));
vi.mock("$lib/stores/hud.svelte", () => ({
	getHudState: () => ({
		links: [],
		isFullyStale: false,
		staleInterfaces: new Set<string>(),
		unbondedLinkCount: 0,
	}),
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getBluetooth: () => undefined,
	getCapabilities: () => undefined,
	getConfig: () => undefined,
	getConnectionState: () => "connected",
	getIsConnected: () => true,
	getLinkTelemetry: () => undefined,
	getModems: () => MODEMS,
	getNetif: () => netif,
	getSharingDiag: () => undefined,
	getStatus: () => undefined,
	getUplinkShaper: () => undefined,
	getUplinkSteering: () => undefined,
	getUplinks: () => undefined,
	getWifi: () => reactiveWifiStatus.value,
}));

describe("the Wi-Fi roster owns present radio names", () => {
	it.each(["hotspot", "station", undefined] as const)(
		"does not list a second Shared LAN zone for Wi-Fi eth9 (%s)",
		(mode) => {
			reactiveWifiStatus.value =
				mode === undefined
					? {}
					: {
							"9": wifiInterfaceSchema.parse({
								ifname: "eth9",
								conn: "qa-connection",
								hw: "02:00:00:00:11:22",
								saved: {},
								mode,
								...(mode === "hotspot"
									? {
											hotspot: {
												name: "QA hotspot",
												available_channels: { auto: { name: "Automatic" } },
											},
										}
									: {}),
							}),
						};
			netif = {
				...NETIF,
				eth8: { tp: 0, enabled: false, ethRole: "shared-lan", ip: "10.42.0.1" },
				eth9: { tp: 0, enabled: false, ethRole: "shared-lan", ip: "10.42.1.1" },
			};
			const { container } = render(NetworkView);
			const zones = within(container).getByTestId("sharing-zones");
			expect(
				within(zones).getByTestId("sharing-zone-shared-lan-eth8").textContent,
			).toContain("eth8");
			expect(Boolean(within(zones).queryByTestId("sharing-zone-hotspot"))).toBe(
				mode === "hotspot",
			);
			if (mode === undefined)
				expect(
					within(zones).getByTestId("sharing-zone-shared-lan-eth9").textContent,
				).toContain("eth9");
			else expect(zones.textContent).not.toContain("eth9");
		},
	);

	it.each([true, false])(
		"lists each device once with eth9 claimed by Wi-Fi=%s",
		(claimEth9) => {
			const names = ["wlx00c0cafea3f2", "wlan0", "wlp3s0", "mlan0"];
			if (claimEth9) names.push("eth9");
			reactiveWifiStatus.value = Object.fromEntries(
				names.map((ifname) => [
					ifname,
					wifiInterfaceSchema.parse({
						ifname,
						conn: "",
						hw: "02:00:00:00:11:22",
						saved: {},
					}),
				]),
			);
			netif = {
				...NETIF,
				mlan0: { tp: 0, enabled: true, ip: "192.168.2.100" },
				eth9: { tp: 0, enabled: true, ip: "192.168.3.100" },
			};

			const { container } = render(NetworkView);

			const radios = [
				...container.querySelectorAll<HTMLElement>('[data-testid="wifi-row"]'),
			];
			expect(radios.map((row) => row.dataset.ifname)).toEqual(names);
			for (const ifname of ["mlan0", "eth9"]) {
				const toggles = container.querySelectorAll(
					`[data-testid="bond-toggle-${ifname}"]`,
				);
				expect(toggles).toHaveLength(1);
				expect(
					toggles[0]
						?.closest('[data-testid="wifi-row"]')
						?.getAttribute("data-ifname"),
				).toBe(ifname === "mlan0" || claimEth9 ? ifname : undefined);
			}
			const pcie = radios.find((row) => row.dataset.ifname === "wlp3s0");
			expect(
				pcie?.querySelector("[data-net-row-title]")?.textContent?.trim(),
			).toBe(claimEth9 ? "Wi-Fi 4" : "Wi-Fi 3");
			const expanded = pcie?.querySelector(
				"details[data-testid='wifi-interface-details']",
			);
			expect(expanded?.querySelector("summary")?.textContent?.trim()).toBe(
				"Details",
			);
			expect(expanded?.querySelector("bdi")?.textContent).toBe("wlp3s0");
			expect(expanded?.hasAttribute("open")).toBe(false);
			expect(
				pcie?.querySelector("[data-net-row] > :first-child")?.textContent,
			).not.toContain("wlp3s0");
		},
	);
});

describe("each isolated dongle is listed once, under Cellular", () => {
	it("renders one row and one bond switch per device", () => {
		const { container } = render(NetworkView);

		expect(
			container.querySelectorAll('[data-testid="modem-row"]'),
		).toHaveLength(2);
		for (const ifname of ["dg0h", "dg1h", "eth0"]) {
			expect(
				container.querySelectorAll(`[data-testid="bond-toggle-${ifname}"]`),
				ifname,
			).toHaveLength(1);
		}
		expect(container.querySelector('[data-testid="netif-dongle"]')).toBeNull();
	});

	it("disables each switch with its OWN link's reason, stated on screen", () => {
		const { container } = render(NetworkView);
		const ownReason: Record<string, string> = {
			dg0h: "network.cellular.bond.noAddress",
			dg1h: "network.dongle.blockedAcquiring",
		};

		for (const row of container.querySelectorAll<HTMLElement>(
			'[data-testid="modem-row"]',
		)) {
			const ifname = row.dataset.ifname ?? "";
			const note = row.querySelector(
				`[data-testid="modem-note"][data-note-key="${ownReason[ifname]}"]`,
			);
			const reason = note?.textContent?.trim() ?? "";
			expect(reason, ifname).not.toBe("");
			// The switch is NAMED by the reason the row states on screen.
			const toggle = within(row).getByRole<HTMLButtonElement>("switch", {
				name: reason,
			});
			expect(toggle.disabled, ifname).toBe(true);
		}
	});
});
