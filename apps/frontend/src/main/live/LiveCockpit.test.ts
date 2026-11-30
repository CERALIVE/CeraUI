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
			onStop: () => {},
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
