// @vitest-environment jsdom
/**
 * WifiSection — the per-adapter mode control.
 *
 * This file used to lock an ICON-ONLY "Switch to Hotspot" trigger plus a
 * separate concurrent-hotspot start button and "AP active" badge. Todo 14
 * replaced all three with ONE Station/Hotspot/Hybrid selector, so the icon-only
 * contract is gone by design — a mode rung's whole job is to carry its word.
 *
 * Every other guarantee that file encoded is preserved here, restated against
 * the control that replaced it:
 *   (a) the hotspot affordance is a button with an accessible name,
 *   (b) it carries a VISIBLE word (the deliberate inversion of the old
 *       icon-only rule — the shared mode vocabulary is the point),
 *   (c) it keeps the 44px touch-target min sizing token,
 *   (d) the in-flight state renders a spinner on the rung being switched to,
 *   (e) a PROVEN concurrent radio starts hybrid with no destructive confirm,
 *
 * #413 put a CREDENTIAL gate in front of every station -> AP transition: the
 * radio may drop the link this page is served over, so nothing dispatches until
 * the operator has seen the name/password and acknowledged them
 * (`acknowledgeCredentials`). The destructive consequence now renders inside that
 * gate instead of the separate band.
 *   (f) station controls stay visible while a concurrent hotspot is active.
 *
 * Todo 32 MOVED that selector behind the row's "Mode" popover, so every rung
 * assertion now opens it first (`openModeControl`) — the guarantees are the same
 * ones, asserted one tap further in. The popover is portalled to `document.body`
 * and the render result's queries are bound to `baseElement`, so they still
 * resolve; a `container`-scoped query would not.
 */
import { m } from "@ceraui/i18n/svelte";
import type { NetifMessage, WifiInterface } from "@ceraui/rpc/schemas";
import { fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearOperation,
	confirmOperation,
	destroyAsyncOperations,
	initAsyncOperations,
	sweepOperations,
} from "$lib/rpc/async-operation.svelte";
import { rpc } from "$lib/rpc/client";
import {
	resetWifiAdapterModes,
	setWifiAdapterModesForTest,
} from "$lib/rpc/wifi-adapter-modes.svelte";

import WifiSection from "./WifiSection.svelte";
import { wifiModeOpKey } from "./wifi-station-lock";

vi.mock("$lib/rpc/client", () => ({
	rpc: {
		network: { configure: vi.fn() },
		wifi: {
			hotspotStart: vi.fn(),
			hotspotStop: vi.fn(),
			hotspotPrepare: vi.fn(async () => ({
				success: true,
				name: "CERALIVE_791c",
				password: "correcthorse",
			})),
			getAdapterModes: vi.fn(async () => ({})),
			setAdapterMode: vi.fn(async () => new Promise(() => {})),
		},
	},
}));
vi.mock("svelte-sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConnectionState: () => "connected",
}));

const HOTSPOT_RUNG = "Hotspot";
const HYBRID_RUNG = "Hybrid";
const TOUCH_MIN_CLASS = "min-h-[var(--touch-target-min)]";

const ALL_MODES_OFFERED = {
	wifi0: {
		ifname: "wlan0",
		mode: "station" as const,
		options: [
			{ mode: "station" as const, available: true },
			{ mode: "hotspot" as const, available: true },
			{ mode: "hybrid" as const, available: true },
		],
	},
};

function wifiIface(overrides: Partial<WifiInterface> = {}): WifiInterface {
	return {
		incarnation: "radio-A",
		ifname: "wlan0",
		conn: "MyNet",
		hw: "hw0",
		available: [
			{ active: true, ssid: "MyNet", signal: 72, security: "WPA2", freq: 5200 },
		],
		saved: {},
		// Station mode + capable of hotspot → the hotspot rung is selectable.
		supports_hotspot: true,
		...overrides,
	} as WifiInterface;
}

function renderSection(iface: Partial<WifiInterface> = {}) {
	const netif: NetifMessage = {
		wlan0: { tp: 1000, enabled: true, ip: "192.168.1.5" },
	} as unknown as NetifMessage;
	return render(WifiSection, {
		props: {
			wifiRadios: [["wifi0", wifiIface(iface)]],
			netif,
			isFullyStale: false,
			staleInterfaces: new Set<string>(),
			onConnect: vi.fn(),
			onOpenCountry: vi.fn(),
		},
	});
}

/** Open the row's "Mode" popover — where the three-rung selector now lives. */
async function openModeControl(device = "wifi0"): Promise<void> {
	const trigger = document.querySelector<HTMLElement>(
		`[data-testid="open-wifi-mode"][data-device="${device}"]`,
	);
	if (!trigger) throw new Error("the Mode affordance is not rendered");
	await fireEvent.click(trigger);
	await tick();
}

/** Wait for the #413 credential gate, tick the acknowledgement, confirm. */
async function acknowledgeCredentials(): Promise<void> {
	const gate = await vi.waitFor(() => {
		const el = document.querySelector<HTMLElement>(
			'[data-testid="hotspot-activation-confirm"][data-phase="ready"]',
		);
		if (!el) throw new Error("the credential gate is not ready");
		return el;
	});
	const ack = gate.querySelector<HTMLElement>('[role="checkbox"]');
	if (!ack) throw new Error("no acknowledgement checkbox");
	await fireEvent.click(ack);
	await tick();
	const activate = gate.querySelector<HTMLElement>(
		'[data-testid="hotspot-confirm-activate"]',
	);
	if (!activate) throw new Error("no confirm button");
	await fireEvent.click(activate);
	await tick();
}

beforeEach(() => {
	initAsyncOperations();
	resetWifiAdapterModes();
});

afterEach(() => {
	clearOperation("hotspot:wifi0");
	clearOperation("wifi-mode:wifi0");
	destroyAsyncOperations();
	resetWifiAdapterModes();
	document.documentElement.removeAttribute("data-layout-mode");
	vi.clearAllMocks();
});

describe("WifiSection — the adapter mode control", () => {
	it.each([false, true])(
		"dismissal settles the correlated admission refusal without resending (reply first: %s)",
		async (replyFirst) => {
			const reply =
				Promise.withResolvers<
					Awaited<ReturnType<typeof rpc.wifi.setAdapterMode>>
				>();
			vi.mocked(rpc.wifi.setAdapterMode).mockReturnValueOnce(reply.promise);
			const { getByRole, getByTestId, queryByTestId } = renderSection({
				mode: "station",
				conn: "",
				available: [],
			});
			await openModeControl();
			await fireEvent.click(getByRole("radio", { name: HOTSPOT_RUNG }));
			await acknowledgeCredentials();
			const refuse = () =>
				reply.resolve({
					success: false,
					error: "radio-changed",
					reason: "current-unobserved",
				});
			if (replyFirst) {
				refuse();
				await tick();
			}
			await fireEvent.click(getByTestId("open-wifi-mode"));
			await vi.waitFor(() =>
				expect(queryByTestId("wifi-mode-selector")).toBeNull(),
			);
			if (!replyFirst) refuse();
			await vi.waitFor(() =>
				expect(getByTestId("wifi-mode-error-wifi0").dataset.error).toBe(
					"radio-changed",
				),
			);
			expect(getByTestId("open-wifi-mode").dataset.pending).toBeUndefined();
			expect(rpc.wifi.setAdapterMode).toHaveBeenCalledTimes(1);
		},
	);

	it("(a) exposes the hotspot affordance as a named radio rung", async () => {
		const { getByRole } = renderSection();
		await openModeControl();
		expect(getByRole("radio", { name: HOTSPOT_RUNG })).toBeTruthy();
	});

	it("keeps the three rungs OUT of the row until the Mode affordance is opened", async () => {
		const { queryByTestId, getByTestId } = renderSection();

		// The mode still reads ONCE on the collapsed row — as the badge beside the
		// adapter's name — and the selector that used to restate it is not mounted.
		expect(getByTestId("wifi-mode-badge").dataset.mode).toBe("station");
		expect(queryByTestId("wifi-mode-selector")).toBeNull();
		expect(document.querySelectorAll('[role="radio"]')).toHaveLength(0);

		await openModeControl();
		expect(getByTestId("wifi-mode-selector").dataset.mode).toBe("station");
		expect(document.querySelectorAll('[role="radio"]').length).toBe(3);
	});

	it("(b) carries a VISIBLE word — the shared mode vocabulary, not an icon", async () => {
		const { getByRole } = renderSection();
		await openModeControl();
		const rung = getByRole("radio", { name: HOTSPOT_RUNG });
		expect(rung.textContent?.trim()).toBe(HOTSPOT_RUNG);
	});

	it("(c) keeps the 44px touch-target min sizing token", async () => {
		const { getByRole } = renderSection();
		await openModeControl();
		expect(getByRole("radio", { name: HOTSPOT_RUNG }).className).toContain(
			TOUCH_MIN_CLASS,
		);

		// …and so does the affordance that reveals it, since that is now the only
		// mode control a finger can reach on the row itself.
		expect(
			document.querySelector<HTMLElement>('[data-testid="open-wifi-mode"]')
				?.className,
		).toContain(TOUCH_MIN_CLASS);
	});

	it("(d) renders a spinner on the rung being switched to while in flight", async () => {
		setWifiAdapterModesForTest(ALL_MODES_OFFERED);
		const { getByRole, getByTestId } = renderSection({
			mode: "station",
			supports_ap_sta_concurrency: true,
		});
		await openModeControl();

		// Hybrid loses nothing, so only the credential gate stands in front of it.
		await fireEvent.click(getByRole("radio", { name: HYBRID_RUNG }));
		await tick();
		await acknowledgeCredentials();
		await tick();

		expect(
			getByTestId("wifi-mode-option-wifi0-hybrid").querySelector("svg"),
		).not.toBeNull();
		expect(getByTestId("wifi-mode-pending-wifi0")).toBeTruthy();
	});

	it("(d2) keeps Station selected when the AP status lands before the terminal", async () => {
		// The device's cached answer: station, with no recorded preference.
		const answer = vi.mocked(rpc.wifi.getAdapterModes);
		answer.mockResolvedValue(ALL_MODES_OFFERED);
		try {
			const radio = {
				mode: "station" as const,
				supports_ap_sta_concurrency: true,
			};
			const { getByRole, getByTestId, rerender } = renderSection(radio);
			await vi.waitFor(() => expect(answer).toHaveBeenCalled());
			await openModeControl();
			await fireEvent.click(getByRole("radio", { name: HYBRID_RUNG }));
			await tick();
			await acknowledgeCredentials();
			await tick();
			expect(getByTestId("wifi-mode-pending-wifi0")).toBeTruthy();

			// The radio reports its AP before the mode terminal arrives.
			await rerender({
				wifiRadios: [
					[
						"wifi0",
						wifiIface({
							...radio,
							hotspot: { name: "AP", available_channels: {} },
						}),
					],
				],
			});
			await tick();

			expect(
				getByRole("radio", { name: "Station" }).getAttribute("aria-checked"),
			).toBe("true");
			expect(
				getByRole("radio", { name: HYBRID_RUNG }).getAttribute("aria-checked"),
			).toBe("false");
			expect(getByTestId("wifi-mode-pending-wifi0")).toBeTruthy();
		} finally {
			answer.mockImplementation(async () => ({}));
		}
	});

	it("(d3) keeps Station selected with no device answer until the matching terminal", async () => {
		const radio = {
			mode: "station" as const,
			supports_ap_sta_concurrency: true,
		};
		const { getByRole, getByTestId, rerender } = renderSection(radio);
		await vi.waitFor(() => expect(rpc.wifi.getAdapterModes).toHaveBeenCalled());
		await openModeControl();
		// The device never answered, so no cached answer names the prior mode.
		expect(getByTestId("wifi-mode-selector").dataset.deviceAnswered).toBe(
			"false",
		);
		await fireEvent.click(getByRole("radio", { name: HYBRID_RUNG }));
		await tick();
		await acknowledgeCredentials();
		await tick();
		expect(getByTestId("wifi-mode-pending-wifi0")).toBeTruthy();

		// The radio reports its AP before the mode terminal arrives.
		await rerender({
			wifiRadios: [
				[
					"wifi0",
					wifiIface({
						...radio,
						hotspot: { name: "AP", available_channels: {} },
					}),
				],
			],
		});
		await tick();
		const checked = (name: string) =>
			getByRole("radio", { name }).getAttribute("aria-checked");
		expect(checked("Station")).toBe("true");
		expect(checked(HYBRID_RUNG)).toBe("false");
		expect(getByTestId("wifi-mode-pending-wifi0")).toBeTruthy();

		// The subscription settles the op on the device's terminal.
		confirmOperation(wifiModeOpKey("wifi0", "radio-A"));
		await tick();
		expect(checked(HYBRID_RUNG)).toBe("true");
		expect(checked("Station")).toBe("false");
	});
});

describe("WifiSection — AP+STA concurrent mode", () => {
	it("(e) starts a proven concurrent hotspot without a destructive confirm", async () => {
		setWifiAdapterModesForTest(ALL_MODES_OFFERED);
		const { getByRole, queryByTestId } = renderSection({
			mode: "station",
			supports_ap_sta_concurrency: true,
		});
		await openModeControl();

		await fireEvent.click(getByRole("radio", { name: HYBRID_RUNG }));
		await tick();

		expect(queryByTestId("wifi-mode-confirm-wifi0")).toBeNull();
		// No destructive band, but no AP starts before its credentials are seen.
		expect(rpc.wifi.setAdapterMode).not.toHaveBeenCalled();
		await acknowledgeCredentials();
		expect(rpc.wifi.setAdapterMode).toHaveBeenCalledWith({
			device: "wifi0",
			incarnation: "radio-A",
			mode: "hybrid",
			awaitTerminal: true,
		});
	});

	it("(f) keeps station controls visible while the concurrent hotspot is active", async () => {
		setWifiAdapterModesForTest({
			wifi0: { ...ALL_MODES_OFFERED.wifi0, mode: "hybrid" },
		});
		const { getByRole, getByTestId } = renderSection({
			mode: "station",
			supports_ap_sta_concurrency: true,
			hotspot: {
				name: "CERALIVE_TEST",
				password: "password1",
				available_channels: {},
			},
		});

		expect(getByRole("button", { name: "Connect" })).toBeTruthy();
		expect(getByTestId("open-hotspot-setup")).toBeTruthy();
		// The row states the mode once, on the badge; the selector agrees with it.
		expect(getByTestId("wifi-mode-badge").dataset.mode).toBe("hybrid");
		await openModeControl();
		expect(getByTestId("wifi-mode-selector").getAttribute("data-mode")).toBe(
			"hybrid",
		);
	});
});

describe("WifiSection — a destructive transition is confirmed first", () => {
	it.each(["activation-failed", "timed_out"] as const)(
		"shows %s for 30 seconds after it becomes terminal",
		async (outcome) => {
			const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
			try {
				if (outcome === "timed_out")
					vi.mocked(rpc.wifi.setAdapterMode).mockReturnValueOnce(
						new Promise(() => {}),
					);
				else
					vi.mocked(rpc.wifi.setAdapterMode).mockResolvedValueOnce({
						success: false,
						error: outcome,
					});
				const { getByRole, getByTestId, queryByTestId } = renderSection({
					mode: "station",
					observed_mode: "station",
					conn: "",
					available: [],
				});
				await openModeControl();
				await fireEvent.click(getByRole("radio", { name: HOTSPOT_RUNG }));
				await acknowledgeCredentials();
				if (outcome === "timed_out") {
					clock.mockReturnValue(300_000);
					sweepOperations(Date.now());
				}
				const error = "wifi-mode-error-wifi0";
				const assertBand = () => {
					const band = getByTestId(error);
					if (outcome === "timed_out")
						expect(band.textContent).toContain(
							m["network.wifiMode.error.notConfirmed"](),
						);
					else expect(band.dataset.error).toBe(outcome);
				};
				await vi.waitFor(assertBand);
				expect(queryByTestId("hotspot-activation-confirm")).toBeNull();
				expect(getByTestId("wifi-mode-badge").dataset.mode).toBe("station");

				sweepOperations(Date.now() + 29_999);
				await tick();
				assertBand();
				sweepOperations(Date.now() + 30_001);
				await tick();
				expect(queryByTestId(error)).toBeNull();
			} finally {
				clock.mockRestore();
			}
		},
	);

	it("lets the operator choose Station when the radio is idle but Hotspot is saved", async () => {
		vi.mocked(rpc.wifi.getAdapterModes).mockResolvedValueOnce({
			wifi0: { ...ALL_MODES_OFFERED.wifi0, desired: "hotspot" },
		});
		const { getByRole, getByTestId, queryByTestId } = renderSection({
			mode: "station",
			observed_mode: "station",
			conn: "",
			available: [],
		});
		await openModeControl();
		await vi.waitFor(() =>
			expect(getByTestId("wifi-mode-selector").dataset.deviceAnswered).toBe(
				"true",
			),
		);

		await fireEvent.click(getByRole("radio", { name: "Station" }));

		expect(getByTestId("wifi-mode-badge").dataset.mode).toBe("station");
		expect(queryByTestId("wifi-mode-confirm-wifi0")).toBeNull();
		expect(rpc.wifi.setAdapterMode).toHaveBeenCalledWith({
			device: "wifi0",
			incarnation: "radio-A",
			mode: "station",
			preferenceOnly: true,
			awaitTerminal: true,
		});
	});

	it("only requests Station from an active hotspot after Stop Hotspot", async () => {
		const { getByRole, getByTestId } = renderSection({
			observed_mode: "hotspot",
			hotspot: { name: "AP", available_channels: {} },
		});
		await openModeControl();
		await fireEvent.click(getByRole("radio", { name: "Station" }));

		expect(getByTestId("wifi-mode-badge").dataset.mode).toBe("hotspot");
		expect(rpc.wifi.setAdapterMode).not.toHaveBeenCalled();
		await fireEvent.click(getByRole("button", { name: "Stop Hotspot" }));
		expect(rpc.wifi.setAdapterMode).toHaveBeenCalledWith({
			device: "wifi0",
			incarnation: "radio-A",
			mode: "station",
			awaitTerminal: true,
		});
	});

	it("arms an inline confirm naming the uplink loss and dispatches NOTHING", async () => {
		setWifiAdapterModesForTest(ALL_MODES_OFFERED);
		const { getByRole, getByTestId } = renderSection({
			mode: "station",
			supports_ap_sta_concurrency: true,
		});
		await openModeControl();

		await fireEvent.click(getByRole("radio", { name: HOTSPOT_RUNG }));
		await tick();

		const gate = getByTestId("hotspot-activation-confirm");
		expect(gate.textContent).toContain("leaves the bond");
		expect(rpc.wifi.setAdapterMode).not.toHaveBeenCalled();

		await acknowledgeCredentials();
		expect(rpc.wifi.setAdapterMode).toHaveBeenCalledWith({
			device: "wifi0",
			incarnation: "radio-A",
			mode: "hotspot",
			awaitTerminal: true,
		});
	});

	it("cancelling the confirm leaves the prior mode and dispatches nothing", async () => {
		setWifiAdapterModesForTest(ALL_MODES_OFFERED);
		const { getByRole, getByTestId, queryByTestId } = renderSection({
			mode: "station",
			supports_ap_sta_concurrency: true,
		});
		await openModeControl();

		await fireEvent.click(getByRole("radio", { name: HOTSPOT_RUNG }));
		await tick();
		await fireEvent.click(getByTestId("hotspot-confirm-cancel"));
		await tick();

		expect(queryByTestId("hotspot-activation-confirm")).toBeNull();
		expect(rpc.wifi.setAdapterMode).not.toHaveBeenCalled();
		expect(getByTestId("wifi-mode-selector").getAttribute("data-mode")).toBe(
			"station",
		);
	});
});
