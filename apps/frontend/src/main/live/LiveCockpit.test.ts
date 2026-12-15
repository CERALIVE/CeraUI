// @vitest-environment jsdom
/**
 * LiveCockpit — post-stream summary "Done" close button (Task T13).
 *
 * Locks the plan's acceptance:
 *   • in summaryMode the footer renders `summary-done`; clicking it fires
 *     `onCloseSummary`;
 *   • outside summaryMode `summary-done` is ABSENT (the Stop control renders
 *     instead), so the escape hatch never leaks into the live surface;
 *   • double-clicking Done is idempotent — the callback simply fires again with
 *     no thrown error (LiveView's closeSummary is idempotent at the source).
 */
import { setLocale } from "@ceraui/i18n/svelte";
import {
	type LinkTelemetryMessage,
	modemSchema,
	type NetifMessage,
	type SourcesMessage,
} from "@ceraui/rpc/schemas";
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
	createLinkNameProjection,
	type LinkNames,
} from "$lib/helpers/link-names";
import type { StreamingOptimismState } from "$lib/rpc/streaming-optimism.svelte";
import * as subscriptions from "$lib/rpc/subscriptions.svelte";
import type { ActiveSummary } from "$lib/streaming/sourceSummary";
import LiveCockpit from "./LiveCockpit.svelte";

beforeAll(() => {
	// The live-mode BitrateAdjuster (bits-ui Slider) installs a ResizeObserver,
	// absent in jsdom — needed only by the non-summaryMode render branch.
	if (!("ResizeObserver" in window)) {
		(window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		};
	}
});

const SUMMARY: ActiveSummary = {
	live: true,
	source: "HDMI Capture",
	resolution: "1080p",
	framerate: 60,
	codec: "H.265",
	inputCodec: undefined,
	passthrough: undefined,
	transport: "SRTLA",
};

function cockpit(
	over: Partial<{
		summaryMode: boolean;
		onCloseSummary: () => void;
		telemetry: LinkTelemetryMessage | null;
		telemetryConnected: boolean;
		isStreaming: boolean;
		measuredBitrateKbps: number;
		onStop: () => void;
		optimismState: StreamingOptimismState;
		linkNames: LinkNames;
		currentNetif: NetifMessage;
	}> = {},
) {
	return render(LiveCockpit, {
		props: {
			liveSummary: SUMMARY,
			sources: undefined as SourcesMessage | undefined,
			bitrate: "6 Mbps",
			bitrateDraft: 6000,
			bitrateLabel: "6 Mbps",
			bitrateMin: 500,
			bitrateMax: 12000,
			sliderMin: 1000,
			sliderMax: 9000,
			step: 250,
			onStep: () => {},
			onSliderChange: () => {},
			onSliderCommit: () => {},
			telemetry: over.telemetry ?? null,
			telemetryConnected: over.telemetryConnected ?? true,
			isStreaming: over.isStreaming ?? false,
			optimismState: over.optimismState ?? ("idle" as StreamingOptimismState),
			onStop: over.onStop ?? (() => {}),
			measuredBitrateKbps: over.measuredBitrateKbps,
			summaryMode: over.summaryMode ?? false,
			onCloseSummary: over.onCloseSummary,
			...(over.linkNames ? { linkNames: over.linkNames } : {}),
			currentNetif: over.currentNetif,
		},
	});
}

const ETH9 = "eth9";
const ETH9_IP = "192.168.1.19";
const ETH9_NETIF: NetifMessage = {
	[ETH9]: { enabled: true, ip: ETH9_IP, tp: 0, ethRole: "uplink" },
};

function wifiRoster(incarnation: string, ssid: string, iface = ETH9) {
	return {
		wifi: {
			"1": {
				ifname: iface,
				incarnation,
				conn: "saved",
				hw: "",
				saved: {},
				available: [
					{ active: true, ssid, signal: 80, security: "WPA2", freq: 2437 },
				],
			},
		},
	};
}

function eth9Link(link_id: string, rtt_ms: number, stale = false) {
	return {
		iface: ETH9,
		conn_id: "0",
		link_id,
		stale,
		rtt_ms,
		nak_count: 0,
		weight_percent: 100,
	};
}

function proofFrame(link: LinkTelemetryMessage["links"][number]) {
	return {
		wifi_proof_required: true,
		links: [link],
	} satisfies LinkTelemetryMessage;
}

it.each([
	{
		outcome: "fresh Ethernet proof",
		stale: false,
		connected: true,
		verified: "ethernet",
		summaryKind: "ethernet",
		display: "Ethernet 10",
		title: "Ethernet 10",
		wifi: false,
	},
	{
		outcome: "Ethernet proof on a modem-shaped interface",
		iface: "wwan0",
		stale: false,
		connected: true,
		verified: "cellular",
		summaryKind: "ethernet",
		display: "Modem 1",
		title: "Ethernet · wwan0",
		wifi: false,
	},
	{
		outcome: "repeated Ethernet proof while the Live display changes to Modem",
		stale: false,
		connected: true,
		verified: "ethernet",
		summaryKind: "ethernet",
		display: "Ethernet 10",
		repeat: { verified: "cellular", display: "Modem" },
		title: "Ethernet 10",
		wifi: false,
	},
	{
		outcome: "Ethernet proof on a USB-tether-shaped interface",
		iface: "usb0",
		stale: false,
		connected: true,
		verified: "ethernet",
		summaryKind: "ethernet",
		display: "USB tether (usb0)",
		title: "Ethernet · usb0",
		wifi: false,
	},
	{
		outcome: "withdrawn proof",
		stale: false,
		connected: true,
		verified: null,
		summaryKind: undefined,
		title: "Wi-Fi · Studio",
		wifi: true,
	},
	{
		outcome: "Ethernet display classification without replacement proof",
		stale: false,
		connected: true,
		verified: "ethernet",
		summaryKind: undefined,
		display: "Ethernet 10",
		title: "Wi-Fi · Studio",
		wifi: true,
	},
	{
		outcome: "stale Ethernet proof",
		stale: true,
		connected: true,
		verified: "ethernet",
		summaryKind: "ethernet",
		title: "Wi-Fi · Studio",
		wifi: true,
	},
	{
		outcome: "disconnected Ethernet proof",
		stale: false,
		connected: false,
		verified: "ethernet",
		summaryKind: "ethernet",
		title: "Wi-Fi · Studio",
		wifi: true,
	},
] as const)(
	"Stop uses the correct summary title after $outcome",
	async ({
		stale,
		connected,
		verified,
		summaryKind,
		title,
		wifi,
		...expected
	}) => {
		using _confirmed = vi
			.spyOn(subscriptions, "getConfirmedLiveStopEpoch")
			.mockReturnValue(1);
		const names = createLinkNameProjection();
		const onStop = vi.fn();
		const iface = expected.iface ?? ETH9;
		const { container, getByTestId, rerender } = cockpit({
			isStreaming: true,
			linkNames: names(wifiRoster("radio", "Studio", iface)),
			telemetry: proofFrame({
				...eth9Link("same-port", 20),
				iface,
				wifi_incarnation: "radio",
			}),
			onStop,
		});
		expect(container.querySelector("[data-link-name]")?.textContent).toBe(
			"Wi-Fi · Studio",
		);
		await rerender({
			linkNames: names({}),
			telemetry: proofFrame({
				...eth9Link("same-port", 21, stale),
				iface,
				verified_kind: verified,
				summary_kind: summaryKind,
			}),
			telemetryConnected: connected,
		});
		if (expected.display !== undefined) {
			expect(container.querySelector("[data-link-name]")?.textContent).toBe(
				expected.display,
			);
		}
		if (expected.repeat !== undefined) {
			await rerender({
				telemetry: proofFrame({
					...eth9Link("same-port", 22),
					iface,
					verified_kind: expected.repeat.verified,
					summary_kind: summaryKind,
				}),
			});
			expect(container.querySelector("[data-link-name]")?.textContent).toBe(
				expected.repeat.display,
			);
		}
		await fireEvent.click(getByTestId("live-bar-stop"));
		await fireEvent.click(getByTestId("live-stop-end"));
		expect(onStop).toHaveBeenCalledOnce();
		await rerender({ isStreaming: false, telemetry: null, summaryMode: true });
		const contribution = getByTestId("ingest-contribution-row");
		expect(
			contribution.querySelector("[data-session-link-name]")?.textContent,
		).toBe(title);
		expect(contribution.querySelector("details bdi")?.textContent).toBe(
			wifi ? iface : undefined,
		);
		if (!wifi) expect(contribution.querySelector("details")).toBeNull();
	},
);

it("recovers the Wi-Fi name on a proof-only frame without resampling the rate or sparkline", async () => {
	const names = createLinkNameProjection();
	const link = eth9Link("same-port", 20);
	const first = {
		...proofFrame(link),
		lastReadMs: 1000,
		measured_bps: 1000000,
	};
	const settled = { ...first, links: [{ ...link, wifi_incarnation: "radio" }] };
	const { container, getByTestId, rerender } = cockpit({
		isStreaming: true,
		linkNames: names(wifiRoster("radio", "Studio")),
		telemetry: first,
		measuredBitrateKbps: 1000,
	});
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		`Link · ${ETH9}`,
	);
	await rerender({ telemetry: settled });
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		"Wi-Fi · Studio",
	);
	const samplesOnProof =
		getByTestId("ingest-sparkline").getAttribute("data-samples");
	await rerender({ telemetry: { ...settled, lastReadMs: 2000 } });
	const samplesAfterNextRead =
		getByTestId("ingest-sparkline").getAttribute("data-samples");
	await rerender({
		telemetry: { ...settled, lastReadMs: 3000, measured_bps: 7000000 },
		measuredBitrateKbps: 7000,
	});
	await rerender({ isStreaming: false, telemetry: null, summaryMode: true });
	expect({
		samplesOnProof,
		samplesAfterNextRead,
		avg: getByTestId("ingest-summary-avg").textContent?.trim(),
		name: container.querySelector("[data-session-link-name]")?.textContent,
	}).toEqual({
		samplesOnProof: "1",
		samplesAfterNextRead: "2",
		avg: "3 Mbps",
		name: "Wi-Fi · Studio",
	});
});

it("records a freshness drop and recovery even when the last successful read timestamp is unchanged", async () => {
	const link = eth9Link("same-port", 20);
	const first = { ...proofFrame(link), lastReadMs: 1000 };
	const { getByTestId, rerender } = cockpit({
		isStreaming: true,
		telemetry: first,
	});
	await rerender({
		telemetry: { ...first, stale: true, links: [{ ...link, stale: true }] },
	});
	await rerender({ telemetry: first });
	expect(getByTestId("ingest-sparkline").getAttribute("data-samples")).toBe(
		"3",
	);
	await rerender({ isStreaming: false, telemetry: null, summaryMode: true });
	expect(getByTestId("ingest-summary-drops").textContent?.trim()).toBe("1");
});

for (const first of ["roster", "sender"] as const) {
	it(`does not attach the replacement Wi-Fi network when ${first} crosses first`, async () => {
		const names = createLinkNameProjection();
		const old = { ...eth9Link("same-port", 20), wifi_incarnation: "old-radio" };
		const next = {
			...eth9Link("same-port", 21),
			wifi_incarnation: "new-radio",
		};
		const replacement = names(wifiRoster("new-radio", "Field"));
		const { container, rerender } = cockpit({
			isStreaming: true,
			linkNames: names(wifiRoster("old-radio", "Studio")),
			telemetry: proofFrame(old),
		});
		const name = () => container.querySelector("[data-link-name]")?.textContent;
		expect(name()).toBe("Wi-Fi · Studio");
		// Also take a fresh sample in the crossed state so it could poison history.
		await rerender(
			first === "roster"
				? {
						telemetry: proofFrame({ ...old, rtt_ms: 22 }),
						linkNames: replacement,
					}
				: { telemetry: proofFrame(next) },
		);
		expect(name()).toBe(`Link · ${ETH9}`);
		expect(
			container.querySelector('[data-testid="ingest-row"] details'),
		).toBeNull();

		await rerender(
			first === "roster"
				? { telemetry: proofFrame(next) }
				: { linkNames: replacement },
		);
		expect(name()).toBe("Wi-Fi · Field");
		await rerender({ isStreaming: false, summaryMode: true });
		expect(
			container.querySelector("[data-session-link-name]")?.textContent,
		).toBe("Wi-Fi · Studio → Wi-Fi · Field");
	});
}

for (const withdrawal of ["explicit", "omitted"] as const) {
	it(`withdraws ${withdrawal} Wi-Fi proof and admits fresh association on the same radio`, async () => {
		const names = createLinkNameProjection();
		const link = eth9Link("same-port", 20);
		const proven = { ...link, wifi_incarnation: "same-radio" };
		const { container, rerender } = cockpit({
			isStreaming: true,
			linkNames: names(wifiRoster("same-radio", "Studio")),
			telemetry: proofFrame(proven),
		});
		const name = () => container.querySelector("[data-link-name]")?.textContent;
		expect(name()).toBe("Wi-Fi · Studio");
		await rerender({
			telemetry: proofFrame(
				withdrawal === "explicit" ? { ...link, verified_kind: null } : link,
			),
			linkNames: names(wifiRoster("same-radio", "Unobserved")),
		});
		expect(name()).toBe(`Link · ${ETH9}`);
		await rerender({
			telemetry: proofFrame(proven),
			linkNames: names(wifiRoster("same-radio", "Studio")),
		});
		await rerender({ linkNames: names(wifiRoster("same-radio", "Field")) });
		expect(name()).toBe("Wi-Fi · Field");
		await rerender({ isStreaming: false, summaryMode: true });
		expect(
			container.querySelector("[data-session-link-name]")?.textContent,
		).toBe("Wi-Fi · Studio → Wi-Fi · Field");
	});
}

it("removes a previously retained unproven Wi-Fi label and class when proof is required", async () => {
	const names = createLinkNameProjection();
	const linkNames = names(wifiRoster("replacement", "Unrelated"));
	const { container, rerender } = cockpit({
		isStreaming: true,
		linkNames,
		telemetry: { links: [eth9Link("old-port", 20)] },
	});
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		"Wi-Fi · Unrelated",
	);
	await rerender({ telemetry: proofFrame(eth9Link("old-port", 21)) });
	await rerender({ isStreaming: false, summaryMode: true });
	expect(container.querySelector("[data-session-link-name]")?.textContent).toBe(
		`Link · ${ETH9}`,
	);
	expect(
		container.querySelector('[data-testid="ingest-contribution-row"] details'),
	).toBeNull();
});

it("keeps legacy Wi-Fi summary attribution when sender version arrives after the first sample", async () => {
	const names = createLinkNameProjection();
	const link = eth9Link("legacy", 20);
	const { container, rerender } = cockpit({
		isStreaming: true,
		linkNames: names(wifiRoster("legacy-radio", "Studio")),
		telemetry: proofFrame(link),
	});
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		`Link · ${ETH9}`,
	);
	await rerender({ telemetry: { links: [link] } });
	await rerender({ isStreaming: false, summaryMode: true });
	expect(container.querySelector("[data-session-link-name]")?.textContent).toBe(
		"Wi-Fi · Studio",
	);
});

async function expectFoldedInterface(row: Element | null, iface: string) {
	if (!row) throw new Error("Link row is missing");
	const details = row.querySelector("details");
	const toggle = details?.querySelector("summary");
	if (!details || !toggle) throw new Error("Interface Details is missing");
	expect(details.open).toBe(false);
	expect(toggle.textContent).not.toContain(iface);
	for (const label of row.querySelectorAll("[title], [aria-label]")) {
		expect(label.getAttribute("title") ?? "").not.toContain(iface);
		expect(label.getAttribute("aria-label") ?? "").not.toContain(iface);
	}
	const closed = row.cloneNode(true);
	if (!(closed instanceof Element))
		throw new Error("Link row is not an element");
	closed.querySelector("details")?.remove();
	expect(closed.textContent).not.toContain(iface);
	await fireEvent.click(toggle);
	expect(details.open).toBe(true);
	expect(details.querySelector("bdi")?.textContent).toBe(iface);
	await fireEvent.click(toggle);
}

it("keeps a removed Wi-Fi link out of raw Live and session labels, without carrying its kind to a new link ID", async () => {
	const iface = "mlan0";
	const names = createLinkNameProjection();
	const roster = names({
		wifi: {
			"1": {
				ifname: iface,
				conn: "saved",
				hw: "",
				saved: {},
				available: [
					{
						active: true,
						ssid: "Studio",
						signal: 80,
						security: "WPA2",
						freq: 2437,
					},
				],
			},
		},
	});
	const absent = names({});
	function frame(id: string, stale = false): LinkTelemetryMessage {
		return {
			links: [
				{
					iface,
					conn_id: "0",
					link_id: id,
					stale,
					rtt_ms: 24,
					nak_count: 0,
					weight_percent: 100,
				},
			],
		};
	}
	const { container, rerender } = cockpit({
		isStreaming: true,
		telemetry: frame("radio"),
		linkNames: roster,
	});
	const live = () => container.querySelector('[data-testid="ingest-row"]');
	expect(live()?.querySelector("[data-link-name]")?.textContent).toBe(
		"Wi-Fi · Studio",
	);
	await waitFor(() =>
		expect(
			container.querySelector("[data-live-glance] li")?.textContent,
		).toContain("Wi-Fi · Studio"),
	);
	await rerender({ linkNames: absent });
	expect(live()?.querySelector("[data-link-name]")?.textContent).toBe("Wi-Fi");
	await rerender({ linkNames: absent, telemetry: frame("radio", true) });
	expect(
		container.querySelector("[data-live-glance] li")?.textContent,
	).toContain("Wi-Fi");
	expect(
		container.querySelector("[data-live-glance] li")?.textContent,
	).not.toContain(iface);
	expect(live()?.querySelector("[data-link-name]")?.textContent).toBe("Wi-Fi");
	expect(
		live()
			?.querySelector("[data-stale-interface]")
			?.getAttribute("data-stale-interface"),
	).toBe(iface);
	expect(live()?.querySelector("details:not([open]) bdi")?.textContent).toBe(
		iface,
	);
	await rerender({ telemetry: frame("radio") });
	expect(live()?.querySelector("[data-link-name]")?.textContent).toBe("Wi-Fi");
	await rerender({ telemetry: frame("replacement") });
	expect(live()?.querySelector("[data-link-name]")?.textContent).toBe(
		`Link · ${iface}`,
	);
	expect(live()?.querySelector("details")).toBeNull();
	await rerender({ isStreaming: false, summaryMode: true, linkNames: roster });
	const rows = [
		...container.querySelectorAll('[data-testid="ingest-contribution-row"]'),
	];
	const radio = rows.find(
		(row) =>
			row.querySelector("[data-session-link-name]")?.textContent ===
			"Wi-Fi · Studio",
	);
	const replacement = rows.find(
		(row) =>
			row.querySelector("[data-session-link-name]")?.textContent ===
			`Link · ${iface}`,
	);
	expect(rows).toHaveLength(2);
	expect(
		radio?.querySelector("[data-session-link-name]")?.hasAttribute("title"),
	).toBe(false);
	expect(radio?.querySelector("details:not([open]) bdi")?.textContent).toBe(
		iface,
	);
	expect(replacement?.querySelector("details")).toBeNull();
	await expectFoldedInterface(radio ?? null, iface);
});

it("does not attribute an unwitnessed stale legacy row to a same-name radio", async () => {
	const iface = "wlan0";
	const names = createLinkNameProjection();
	const linkNames = names({
		wifi: { "1": { ifname: iface, conn: "", hw: "", saved: {} } },
	});
	const { container, rerender } = cockpit({
		isStreaming: true,
		linkNames,
		telemetry: {
			links: [
				{
					iface,
					conn_id: "0",
					stale: true,
					rtt_ms: 24,
					nak_count: 0,
					weight_percent: 100,
				},
			],
		},
	});
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		`Link · ${iface}`,
	);
	expect(
		container.querySelector('[data-testid="ingest-row"] details'),
	).toBeNull();
	await rerender({ isStreaming: false, summaryMode: true });
	const row = container.querySelector(
		'[data-testid="ingest-contribution-row"]',
	);
	expect(row?.querySelector("[data-session-link-name]")?.textContent).toBe(
		`Link · ${iface}`,
	);
	expect(row?.querySelector("details")).toBeNull();
});

it("keeps settled Wi-Fi eth9 in history when its roster disappears", async () => {
	const iface = "eth9";
	const names = createLinkNameProjection();
	const roster = names({
		wifi: { "1": { ifname: iface, conn: "", hw: "", saved: {} } },
	});
	const frame = (id: string, rtt: number): LinkTelemetryMessage => ({
		links: [eth9Link(id, rtt)],
	});
	const { container, rerender } = cockpit({
		isStreaming: true,
		telemetry: frame("radio", 20),
		linkNames: roster,
		currentNetif: ETH9_NETIF,
	});
	const liveName = () =>
		container.querySelector("[data-link-name]")?.textContent;
	expect(liveName()).toBe("Wi-Fi 1");
	const active = container.querySelector('[data-testid="ingest-row"]');
	const activeDetail = active?.querySelector("details");
	expect(activeDetail?.open).toBe(false);
	expect(activeDetail?.querySelector("bdi")?.textContent).toBe(iface);
	const toggle = activeDetail?.querySelector("summary");
	if (!toggle) throw new Error("Wi-Fi link has no Details");
	await fireEvent.click(toggle);
	expect(activeDetail?.open).toBe(true);
	await rerender({
		telemetry: { ...frame("radio", 23), stale: true },
		linkNames: names({}),
		currentNetif: {},
	});
	expect(liveName()).toBe("Wi-Fi");
	await rerender({
		isStreaming: false,
		summaryMode: true,
		linkNames: names({}),
	});
	const rows = [
		...container.querySelectorAll('[data-testid="ingest-contribution-row"]'),
	];
	expect(
		rows.map(
			(row) => row.querySelector("[data-session-link-name]")?.textContent,
		),
	).toEqual(["Wi-Fi 1"]);
	expect(rows[0]?.querySelector("details:not([open]) bdi")?.textContent).toBe(
		iface,
	);
});

it("recognizes a Wi-Fi eth9 after sender telemetry arrives before its roster", async () => {
	const iface = ETH9;
	const names = createLinkNameProjection();
	const roster = names({
		wifi: { "1": { ifname: iface, conn: "", hw: "", saved: {} } },
	});
	const frame = (rtt: number): LinkTelemetryMessage => ({
		links: [eth9Link("late-radio", rtt)],
	});
	const { container, rerender } = cockpit({
		isStreaming: true,
		telemetry: frame(20),
		linkNames: names({}),
		currentNetif: ETH9_NETIF,
	});
	await rerender({ linkNames: roster });
	await rerender({ telemetry: frame(21) });
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		"Wi-Fi 1",
	);
	expect(
		container.querySelector(
			'[data-testid="ingest-row"] details:not([open]) bdi',
		)?.textContent,
	).toBe(iface);
	await waitFor(() =>
		expect(
			container.querySelector("[data-live-glance] li")?.textContent,
		).toContain("Wi-Fi 1"),
	);
	expect(
		container.querySelector("[data-live-glance] li")?.textContent,
	).not.toContain(iface);
	await rerender({ telemetry: frame(22) });
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		"Wi-Fi 1",
	);
	await rerender({ telemetry: { links: [eth9Link("late-radio", 23, true)] } });
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		`Link · ${ETH9}`,
	);
	await rerender({ isStreaming: false, summaryMode: true });
	const ended = container.querySelector(
		'[data-testid="ingest-contribution-row"]',
	);
	expect(ended?.querySelector("[data-session-link-name]")?.textContent).toBe(
		`Link · ${ETH9}`,
	);
	expect(ended?.querySelector("details")).toBeNull();
});

it("localizes an unclassified link in es-419 without changing its interface", async () => {
	setLocale("es");
	try {
		const { container, rerender } = cockpit({
			isStreaming: true,
			telemetry: { links: [eth9Link("role-only", 24)] },
			currentNetif: ETH9_NETIF,
		});
		const active = container.querySelector('[data-testid="ingest-row"]');
		expect(active?.querySelector("[data-link-name]")?.textContent).toBe(
			`Enlace · ${ETH9}`,
		);
		expect(active?.getAttribute("data-iface")).toBe(ETH9);
		expect(active?.querySelector("details")).toBeNull();
		await rerender({ isStreaming: false, summaryMode: true });
		expect(
			container.querySelector("[data-session-link-name]")?.textContent,
		).toBe(`Enlace · ${ETH9}`);
	} finally {
		setLocale("en");
	}
});

it("keeps a confirmed cellular label and history when the same ifname gains a radio claim", async () => {
	const project = createLinkNameProjection();
	const modem = modemSchema.parse({
		ifname: ETH9,
		name: "RM520N",
		model: "RM520N",
		sim_network: "Northwind",
		network_type: { supported: [], active: null },
	});
	const { container, rerender } = cockpit({
		isStreaming: true,
		telemetry: { links: [eth9Link("modem", 20)] },
		linkNames: project({ modems: { "1": modem } }),
		currentNetif: ETH9_NETIF,
	});
	const name = () => container.querySelector("[data-link-name]")?.textContent;
	expect(name()).toBe("Northwind · RM520N");
	await rerender({
		telemetry: { links: [eth9Link("modem", 21, true)] },
		linkNames: project({
			wifi: { "1": { ifname: ETH9, conn: "", hw: "", saved: {} } },
		}),
	});
	expect(name()).toBe("Northwind · RM520N");
	expect(
		container.querySelector('[data-testid="ingest-row"] details'),
	).toBeNull();
	await rerender({ isStreaming: false, summaryMode: true });
	expect(container.querySelector("[data-session-link-name]")?.textContent).toBe(
		"Northwind · RM520N",
	);
});

it("does not claim Ethernet from a role alone", async () => {
	const { container, rerender } = cockpit({
		isStreaming: true,
		telemetry: { links: [eth9Link("role-only", 24)] },
		currentNetif: ETH9_NETIF,
	});
	const active = container.querySelector('[data-testid="ingest-row"]');
	expect(active?.querySelector("[data-link-name]")?.textContent).toBe(
		`Link · ${ETH9}`,
	);
	expect(active?.querySelector("details")).toBeNull();
	await waitFor(() =>
		expect(
			container.querySelector("[data-live-glance] li")?.textContent,
		).toContain(`Link · ${ETH9}`),
	);
	await rerender({ isStreaming: false, summaryMode: true });
	const ended = container.querySelector(
		'[data-testid="ingest-contribution-row"]',
	);
	expect(ended?.querySelector("[data-session-link-name]")?.textContent).toBe(
		`Link · ${ETH9}`,
	);
	expect(ended?.querySelector("details")).toBeNull();
});

it("does not transfer a same-name radio claim across competing sender IDs", async () => {
	const names = createLinkNameProjection();
	const roster = names({
		wifi: { "1": { ifname: ETH9, conn: "", hw: "", saved: {} } },
	});
	const old = eth9Link("unknown-first", 20);
	const radio = { ...eth9Link("competing", 31), conn_id: "1" };
	const { container, rerender } = cockpit({
		isStreaming: true,
		telemetry: { links: [old] },
		linkNames: names({}),
		currentNetif: ETH9_NETIF,
	});
	await rerender({ linkNames: roster, telemetry: { links: [old, radio] } });
	const active = () => [
		...container.querySelectorAll('[data-testid="ingest-row"]'),
	];
	expect(
		active().map((row) => row.querySelector("[data-link-name]")?.textContent),
	).toEqual([`Link · ${ETH9}`, `Link · ${ETH9}`]);
	await rerender({ telemetry: { links: [radio] } });
	expect(active()[0]?.querySelector("[data-link-name]")?.textContent).toBe(
		`Link · ${ETH9}`,
	);
	await rerender({ telemetry: { links: [old] } });
	expect(active()[0]?.querySelector("[data-link-name]")?.textContent).toBe(
		`Link · ${ETH9}`,
	);
	await rerender({ isStreaming: false, summaryMode: true });
	const ended = [
		...container.querySelectorAll('[data-testid="ingest-contribution-row"]'),
	];
	expect(
		ended.map(
			(row) => row.querySelector("[data-session-link-name]")?.textContent,
		),
	).toEqual([`Link · ${ETH9}`, `Link · ${ETH9}`]);
	for (const row of ended) expect(row.querySelector("details")).toBeNull();
});

it("keeps the carrier and model when Live first opens on stale modem data", async () => {
	const iface = "wwan0";
	const linkNames = createLinkNameProjection()({
		modems: {
			"1": modemSchema.parse({
				ifname: iface,
				name: "RM520N",
				model: "RM520N",
				sim_network: "Northwind",
				network_type: { supported: [], active: null },
			}),
		},
	});
	const { container, rerender } = cockpit({
		isStreaming: true,
		linkNames,
		telemetry: {
			stale: true,
			links: [
				{
					iface,
					conn_id: "0",
					link_id: "modem",
					stale: true,
					rtt_ms: 24,
					nak_count: 0,
					weight_percent: 100,
				},
			],
		},
	});
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		"Northwind · RM520N",
	);
	await waitFor(() =>
		expect(
			container.querySelector("[data-live-glance] li")?.textContent,
		).toContain("Northwind · RM520N"),
	);
	await rerender({
		linkNames: createLinkNameProjection()({}),
		telemetry: { links: [{ ...eth9Link("modem", 25), iface }] },
	});
	expect(container.querySelector("[data-link-name]")?.textContent).toBe(
		`Link · ${iface}`,
	);
	await rerender({ isStreaming: false, summaryMode: true });
	expect(container.querySelector("[data-session-link-name]")?.textContent).toBe(
		`Link · ${iface}`,
	);
});

describe("LiveCockpit — post-stream Done button", () => {
	it("renders summary-done in summaryMode and fires onCloseSummary on click", async () => {
		const onCloseSummary = vi.fn();
		const { getByTestId } = cockpit({ summaryMode: true, onCloseSummary });

		const done = getByTestId("summary-done");
		expect(done).not.toBeNull();

		await fireEvent.click(done);
		expect(onCloseSummary).toHaveBeenCalledTimes(1);
	});

	it("does NOT render summary-done outside summaryMode", () => {
		const { queryByTestId } = cockpit({
			summaryMode: false,
			isStreaming: true,
			optimismState: "streaming" as StreamingOptimismState,
		});
		expect(queryByTestId("summary-done")).toBeNull();
	});

	it("double-clicking Done is idempotent — no error, callback fires each time", async () => {
		const onCloseSummary = vi.fn();
		const { getByTestId } = cockpit({ summaryMode: true, onCloseSummary });

		const done = getByTestId("summary-done");
		await fireEvent.click(done);
		await fireEvent.click(done);

		expect(onCloseSummary).toHaveBeenCalledTimes(2);
	});
});

describe("LiveCockpit: closing the post-stream summary", () => {
	it("puts a named close button beside the summary heading", async () => {
		const onCloseSummary = vi.fn();
		const { getByTestId, getByRole } = cockpit({
			summaryMode: true,
			onCloseSummary,
		});

		const heading = getByRole("heading", { name: "Summary" });
		const close = getByTestId("summary-close");
		expect(close.getAttribute("aria-label")).toBe("Close summary");
		expect(heading.parentElement?.contains(close)).toBe(true);

		await fireEvent.click(close);
		expect(onCloseSummary).toHaveBeenCalledTimes(1);
	});

	it("gives the close button a full touch target", () => {
		const { getByTestId } = cockpit({ summaryMode: true });
		const close = getByTestId("summary-close");
		// The hit-area overlay lifts both axes to 44 px in touch layouts and
		// phone-width touch regions; the row is such a region.
		expect(close.getAttribute("data-touch-target")).toBe("hit-area");
		expect(close.closest("[data-touch-region]")).not.toBeNull();
	});

	it("makes Done the bar's primary action, not a grey secondary", () => {
		const { getByTestId } = cockpit({ summaryMode: true });
		const done = getByTestId("summary-done");
		expect(done.className).toContain("bg-primary");
		expect(done.className).not.toContain("bg-secondary");
	});

	it("has no close button and keeps the Telemetry heading while live", () => {
		const { queryByTestId, getByRole } = cockpit({
			summaryMode: false,
			isStreaming: true,
			optimismState: "streaming" as StreamingOptimismState,
		});
		expect(queryByTestId("summary-close")).toBeNull();
		expect(getByRole("heading", { name: "Telemetry" })).toBeTruthy();
	});
});
