// @vitest-environment jsdom
/**
 * HudBar — dead-state honesty + one verdict line (Task 8, Live-Data Discipline).
 *
 * Locks the three explicit sheet lifecycle states (live / idle / offline):
 * bitrate renders "—" (never a dimmed stale number) outside `live`; idle vs
 * offline expose distinct `data-state`; the sheet carries exactly ONE
 * status-wording node (the consolidated verdict line), never the deleted
 * standalone Status row or the old lifecycle wording in the sheet description.
 */
import { m, setLocale } from "@ceraui/i18n/svelte";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	beginOperation,
	destroyAsyncOperations,
	getOperationPhase,
	initAsyncOperations,
} from "$lib/rpc/async-operation.svelte";
import { noteLinkState, receiveEvidence } from "$lib/rpc/session-epoch.svelte";
import { selectStatusFields } from "$lib/rpc/status-field-order";
import {
	getDisplayRefreshNonce,
	requestDisplayRefresh,
	resetDisplayRefresh,
} from "$lib/stores/display-refresh.svelte";
import type {
	HealthIndicator,
	HealthRollup,
} from "$lib/stores/stream-health.svelte";
import * as healthStore from "$lib/stores/stream-health.svelte";
import { UNCONFIRMED_STOP_OPERATION } from "$lib/streaming/unconfirmed-stream";
import {
	claimOperatorStop,
	noteStartRecoveryUnknown,
	ownStartAttempt,
	resetUnresolvedStreamActions,
	settleOperatorStop,
	settleStartRecoveryEvidence,
} from "$lib/streaming/unresolved-stream-actions.svelte";
import type { HudState, LinkSignal } from "$lib/types/hud";

import { streamLifecycleFixture as stream } from "../tests/fixtures/reactive-stream-lifecycle.svelte";
import HudBar from "./HudBar.svelte";

type SocTelemetry = {
	temp: number | null;
	voltage: number | null;
	current: number | null;
	isStale: boolean;
};

const state = vi.hoisted(() => ({
	eink: false,
	restartRequired: false,
	automaticWait: false,
	hud: undefined as HudState | undefined,
	health: "unknown" as HealthIndicator,
	rollup: null as HealthRollup | null,
	soc: {
		temp: null,
		voltage: null,
		current: null,
		isStale: false,
	} as SocTelemetry,
}));

vi.mock("$lib/rpc/client", () => ({}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => ({
		stream_lifecycle: stream.lifecycle,
		stop_restart_required: state.restartRequired,
		automatic_start_pending: state.automaticWait,
	}),
}));
vi.mock("$lib/rpc/streaming-optimism.svelte", () => ({
	getStreamingAttemptGeneration: () => 7,
}));

vi.mock("$lib/stores/hud.svelte", () => ({
	getHudState: () => state.hud,
	getSocTelemetry: () => state.soc,
}));

vi.mock("$lib/stores/stream-health.svelte", () => ({
	getStreamHealthState: () => state.health,
	getStreamHealthRollup: () => state.rollup,
}));

vi.mock("$lib/stores/buffering.svelte", () => ({
	getBufferingState: () => null,
}));

vi.mock("$lib/stores/display-profile.svelte", () => ({
	getDisplayProfile: () => ({ theme: state.eink ? "eink" : "lcd" }),
	getDisplayRefreshNonce: () => getDisplayRefreshNonce(),
	prefersEinkTheme: () => state.eink,
}));

const noop = vi.hoisted(() => async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));
vi.mock("$lib/components/custom/BondConstellation.svelte", noop);
vi.mock("$lib/components/custom/BufferingIndicator.svelte", noop);
vi.mock("$lib/components/custom/LinkIndicator.svelte", noop);
vi.mock("$lib/components/custom/Badge.svelte", noop);

function makeHud(overrides: Partial<HudState> = {}): HudState {
	return {
		isStreaming: false,
		isStreamingStale: false,
		bitrateKbps: null,
		measuredBitrateKbps: null,
		bitrateCeilingKbps: null,
		isBitrateBelowCeiling: false,
		isBitrateStale: false,
		links: [],
		unbondedLinkCount: 0,
		staleInterfaces: new Set<string>(),
		temperature: null,
		voltage: null,
		current: null,
		isSensorsStale: false,
		isConnected: true,
		isFullyStale: false,
		isUpdating: false,
		lastUpdatedAt: {
			streaming: Date.now() - 60_000,
			sensors: Date.now() - 60_000,
			modems: null,
		},
		...overrides,
	};
}

function healthyRollup(): HealthRollup {
	return {
		state: "healthy",
		process: { alive: true },
		frames: { advancing: true, count: 100 },
		srt: { reconnecting: false, reconnectCount: 0 },
		bond: { linkCount: 2, activeLinks: 2 },
	};
}

async function openSheet(): Promise<HTMLElement> {
	const trigger = document.querySelector<HTMLElement>("[data-hud-region]");
	if (!trigger) throw new Error("HUD trigger not rendered");
	await fireEvent.click(trigger);
	return waitFor(() => screen.getByRole("dialog"));
}

function stripBitrate(): HTMLElement {
	// Keyed on the testid, not on a title/label — the heading now switches
	// between "Bitrate" and "Target" depending on whether the figure is measured.
	const el = document.querySelector<HTMLElement>('[data-testid="hud-bitrate"]');
	if (!el) throw new Error("strip bitrate badge not rendered");
	return el;
}

function compactStrip(): HTMLElement {
	const el = document.querySelector<HTMLElement>("[data-hud-region]");
	if (!el) throw new Error("HUD compact strip not rendered");
	return el;
}

/**
 * Every `hud-`-prefixed testid the COMPACT strip is allowed to carry.
 *
 * `docs/agents/device-first-source-model-go-live-card.md` → "HUD 4-fact scope": the strip states exactly FOUR facts — the
 * lifecycle badge, the health verdict, the bitrate, and ONE temperature chip.
 * The link overflow count summarizes the existing badges, not another metric.
 * Only the bitrate fact is `hud-`-keyed, and these three ids are all of it (the
 * headline plus its two qualifiers). Growing this list is a documented UX
 * regression, not a routine update — a budget is undone by good commits one at
 * a time unless something counts them.
 */
const STRIP_HUD_TESTIDS = [
	"hud-bitrate",
	"hud-bitrate-limit",
	"hud-bitrate-target",
] as const;

function stripHudTestIds(): string[] {
	return [
		...compactStrip().querySelectorAll<HTMLElement>('[data-testid^="hud-"]'),
	]
		.map((el) => el.getAttribute("data-testid") ?? "")
		.sort();
}

function throttledLiveHud(): HudState {
	return makeHud({
		isStreaming: true,
		bitrateKbps: 4100,
		measuredBitrateKbps: 3200,
		bitrateCeilingKbps: 6000,
		isBitrateBelowCeiling: true,
	});
}

function degradedRollup(detail = "No frames advancing"): HealthRollup {
	return {
		state: "degraded",
		reason: { component: "frames", detail },
		process: { alive: true },
		frames: { advancing: false, count: 0 },
		srt: { reconnecting: false, reconnectCount: 0 },
		bond: { linkCount: 2, activeLinks: 2 },
	};
}

function classesOf(el: HTMLElement): string[] {
	return el.className.split(/\s+/).filter(Boolean);
}

beforeEach(() => {
	stream.reset();
	state.restartRequired = false;
	state.automaticWait = false;
	noteLinkState("connected");
	selectStatusFields({ is_streaming: false }, receiveEvidence(), false);
	state.hud = makeHud();
	state.health = "unknown";
	state.rollup = null;
	state.soc = { temp: null, voltage: null, current: null, isStale: false };
});

afterEach(() => {
	destroyAsyncOperations();
	resetUnresolvedStreamActions();
	vi.useRealTimers();
});

describe("HudBar unconfirmed stream", () => {
	const lead = () =>
		compactStrip().querySelector('[id$="-lifecycle"]')?.textContent?.trim();

	it.each([
		["reconciling", false, "idle"],
		["stop_failed", true, "healthy"],
	] as const)(
		"%s overrides retained streaming=%s and %s health in the strip and sheet",
		async (phase, isStreaming, health) => {
			stream.lifecycle = phase;
			state.hud = makeHud({ isStreaming, bitrateKbps: 4100 });
			state.health = health;
			state.rollup = { ...healthyRollup(), state: health };
			setLocale("es");
			try {
				render(HudBar);
				expect(lead()).toBe("Desconocido");
				const indicator = screen.getByTestId("stream-health");
				expect(indicator.dataset.state).toBe("unknown");
				expect(indicator.title).toContain("Desconocido");
				expect(
					within(compactStrip()).getByRole("button", {
						name: "Desconocido",
						description: "Expandir detalles",
					}),
				).toBe(compactStrip().querySelector("button"));
				expect(stripBitrate().textContent?.trim()).toBe("—");
				const sheet = within(await openSheet());
				expect(sheet.getByTestId("hud-sheet-subtitle").dataset.state).toBe(
					"unknown",
				);
				expect(
					sheet.getByTestId("stream-health-state").textContent?.trim(),
				).toBe("Desconocido");
				expect(sheet.queryByTestId("hud-constellation")).toBeNull();
			} finally {
				setLocale("en");
			}
		},
	);

	it.each(["degraded", "dead"] as const)(
		"keeps a %s warning alongside uncertainty",
		async (health) => {
			stream.lifecycle = "reconciling";
			state.health = health;
			state.rollup = { ...degradedRollup("Link lost"), state: health };
			render(HudBar);
			const warning = health === "dead" ? "Dead" : "Degraded";
			expect(lead()).toBe("Unknown");
			expect(screen.getByRole("button", { name: `Unknown ${warning}` })).toBe(
				compactStrip().querySelector("button"),
			);
			const sheet = within(await openSheet());
			expect(sheet.getByTestId("stream-health-state").textContent).toContain(
				warning,
			);
			expect(sheet.getByTestId("stream-health-reason-detail").textContent).toBe(
				"Link lost",
			);
		},
	);

	it("keeps Offline ahead of uncertainty", async () => {
		stream.lifecycle = "stop_failed";
		state.hud = makeHud({ isFullyStale: true, isConnected: false });
		render(HudBar);
		expect(lead()).toBe("Offline");
		const sheet = within(await openSheet());
		expect(sheet.getByTestId("stream-health-state").textContent).toContain(
			"No signal",
		);
	});

	it("does not mistake legacy omission or automatic waiting for uncertainty", () => {
		state.automaticWait = true;
		render(HudBar);
		expect(lead()).toBe("Idle");
	});

	it("shows a restart hold even with a retained true flag", () => {
		state.restartRequired = true;
		state.hud = throttledLiveHud();
		render(HudBar);
		expect(lead()).toBe("Unknown");
	});

	it("keeps an unresolved Stop after timeout and reconnect until settlement", () => {
		vi.useFakeTimers();
		initAsyncOperations();
		const owner = claimOperatorStop();
		beginOperation(UNCONFIRMED_STOP_OPERATION);
		stream.lifecycle = "stopping";
		render(HudBar);
		expect(lead()).toBe("Unknown");
		flushSync(() => vi.advanceTimersByTime(16_000));
		expect(getOperationPhase(UNCONFIRMED_STOP_OPERATION)).toBe("timed_out");
		expect(lead()).toBe("Unknown");
		noteLinkState("disconnected");
		noteLinkState("connected");
		stream.lifecycle = undefined;
		selectStatusFields({ is_streaming: false }, receiveEvidence(), false);
		flushSync();
		expect(lead()).toBe("Unknown");
		flushSync(() => settleOperatorStop(owner));
		expect(lead()).toBe("Idle");
	});

	it("keeps stopping unknown after acknowledgement while the operation is pending", () => {
		beginOperation(UNCONFIRMED_STOP_OPERATION);
		settleOperatorStop(claimOperatorStop());
		stream.lifecycle = "stopping";
		render(HudBar);
		expect(lead()).toBe("Unknown");
		stream.lifecycle = "idle";
		flushSync();
		expect(lead()).toBe("Idle");
	});

	it("shows exhausted Start recovery over held idle, not after fresh settlement", async () => {
		stream.lifecycle = "idle";
		ownStartAttempt(7);
		noteStartRecoveryUnknown(7);
		render(HudBar);
		const sheet = within(await openSheet());
		const verdict = sheet.getByTestId("stream-health-state");
		expect(verdict.textContent?.trim()).toBe("Unknown");
		settleStartRecoveryEvidence(
			{ stream_lifecycle: "idle" },
			receiveEvidence(),
		);
		flushSync();
		expect(verdict.textContent?.trim()).toBe("Idle");
	});

	it.each([false, true])(
		"withdraws retained streaming=%s until this link delivers the flag",
		(isStreaming) => {
			state.hud = makeHud({ isStreaming });
			selectStatusFields(
				{ is_streaming: isStreaming },
				receiveEvidence(),
				false,
			);
			render(HudBar);
			const known = isStreaming ? "Live" : "Idle";
			expect(lead()).toBe(known);
			noteLinkState("disconnected");
			noteLinkState("connected");
			selectStatusFields({ ssh: undefined }, receiveEvidence(), isStreaming);
			flushSync();
			expect(lead()).toBe("Unknown");
			selectStatusFields(
				{ is_streaming: isStreaming },
				receiveEvidence(),
				isStreaming,
			);
			flushSync();
			expect(lead()).toBe(known);
		},
	);

	it("debounces the current verdict and never speaks a stream edge across uncertainty", () => {
		vi.useFakeTimers();
		state.hud = {
			...makeHud(),
			get isStreaming() {
				return stream.streaming;
			},
		};
		render(HudBar);
		const summary = screen.getByTestId("hud-telemetry-status");
		const edge = screen.getByTestId("hud-transition-status");
		const advance = (ms: number) => flushSync(() => vi.advanceTimersByTime(ms));
		advance(1500);
		expect(summary.textContent).toBe("Idle · Bitrate: — · Network: 0");
		stream.streaming = true;
		flushSync();
		advance(1499);
		expect(edge.textContent).toBe("");
		stream.lifecycle = "reconciling";
		flushSync();
		advance(1499);
		expect(summary.textContent).toBe("");
		expect(edge.textContent).toBe("");
		advance(1);
		expect(summary.textContent).toBe("Unknown · Bitrate: — · Network: 0");
		expect(edge.textContent).toBe("");
		stream.lifecycle = "streaming";
		flushSync();
		advance(1500);
		expect(summary.textContent).toBe("Live · Bitrate: — · Network: 0");
		expect(edge.textContent).toBe("");
		stream.streaming = false;
		stream.lifecycle = "idle";
		flushSync();
		advance(1499);
		expect(edge.textContent).toBe("");
		advance(1);
		expect(edge.textContent).toBe("Streaming stopped");
		stream.streaming = true;
		stream.lifecycle = "streaming";
		flushSync();
		advance(1500);
		expect(edge.textContent).toBe("Streaming started");
		stream.lifecycle = "stop_failed";
		flushSync();
		advance(1500);
		expect(edge.textContent).toBe("");
	});

	it("announces a real bonded link drop during uncertainty", () => {
		vi.useFakeTimers();
		stream.lifecycle = "reconciling";
		const link: LinkSignal = {
			id: "eth0",
			type: "ethernet",
			linkIndex: 0,
			signal: null,
			label: "Ethernet",
			isConnected: true,
			isStale: false,
			throughputKbps: null,
			rateTxKbps: null,
			rateRxKbps: null,
			enabled: true,
			connectionState: "connected",
		};
		state.hud = {
			...makeHud(),
			get links() {
				return stream.lifecycle === "reconciling" ? [link] : [];
			},
		};
		render(HudBar);
		stream.lifecycle = "stop_failed";
		flushSync();
		const edge = screen.getByTestId("hud-transition-status");
		flushSync(() => vi.advanceTimersByTime(1499));
		expect(edge.textContent).toBe("");
		flushSync(() => vi.advanceTimersByTime(1));
		expect(edge.textContent).toBe("A bonded link dropped");
	});
});

describe("HudBar trigger label in name", () => {
	it.each([
		{ visible: "Idle", isStreaming: false, isFullyStale: false },
		{ visible: "Live", isStreaming: true, isFullyStale: false },
		{ visible: "Offline", isStreaming: true, isFullyStale: true },
	])(
		"names only the visible $visible verdict and distinct health",
		(lifecycle) => {
			state.hud = makeHud(lifecycle);
			state.health = "degraded";
			state.rollup = degradedRollup();
			render(HudBar);

			expect(
				screen.getByRole("button", {
					name: `${lifecycle.visible} Degraded`,
					description: "Expand details",
				}),
			).toBe(compactStrip().querySelector("button"));
			expect(screen.getByTestId("stream-health-reason").textContent).toBe(
				"No frames advancing",
			);
		},
	);

	it("names an idle six-link HUD once while keeping link telemetry accessible", () => {
		state.health = "idle";
		state.hud = makeHud({
			links: Array.from(
				{ length: 6 },
				(_, linkIndex): LinkSignal => ({
					id: `wwan${linkIndex}`,
					type: "modem",
					linkIndex,
					signal: 75,
					label: `Modem ${linkIndex + 1}`,
					isConnected: true,
					isStale: false,
					throughputKbps: 0,
					rateTxKbps: 0,
					rateRxKbps: 0,
					enabled: true,
					connectionState: "connected",
				}),
			),
		});
		render(HudBar);

		expect(
			within(compactStrip()).getByRole("button", {
				name: "Idle",
				description: "Expand details",
			}),
		).toBe(compactStrip().querySelector("button"));
		expect(
			within(compactStrip()).getAllByRole("img", {
				name: /^Network L[1-6]: 75%$/,
			}),
		).toHaveLength(6);
	});
});

describe("HudBar bitrate honesty — absence renders as absence", () => {
	it("idle (not streaming): strip bitrate is '—', never a dimmed number", () => {
		state.hud = makeHud({ isStreaming: false, bitrateKbps: null });
		render(HudBar);
		const badge = stripBitrate();
		expect(badge.textContent?.trim()).toBe("—");
		expect(badge.className).not.toContain("opacity-50");
	});

	it("offline (streaming but fully stale): strip bitrate is '—', NOT a dimmed stale number", () => {
		// bitrateKbps still carries the last-known value; the render must still be "—".
		state.hud = makeHud({
			isStreaming: true,
			isFullyStale: true,
			bitrateKbps: 6000,
			isBitrateStale: true,
		});
		render(HudBar);
		const badge = stripBitrate();
		expect(badge.textContent?.trim()).toBe("—");
		expect(badge.className).not.toContain("opacity-50");
	});

	it("live: strip bitrate shows the real value, not '—'", () => {
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 6000 });
		render(HudBar);
		expect(stripBitrate().textContent?.trim()).not.toBe("—");
	});
});

// A board session held the engine's setpoint at a steady 4.1 Mbps while zero
// frames reached the network: the number an operator reads as "the bitrate"
// could not distinguish streaming from streaming nothing. The measured bond
// throughput can, so it takes the headline and the setpoint is labelled Target.
describe("HudBar bitrate — measured takes the headline, setpoint is 'Target'", () => {
	it("headlines the MEASURED figure and demotes the setpoint to a Target chip", () => {
		state.hud = makeHud({
			isStreaming: true,
			bitrateKbps: 4100,
			measuredBitrateKbps: 3200,
		});
		render(HudBar);

		const badge = stripBitrate();
		expect(badge.getAttribute("data-measured")).toBe("true");
		expect(badge.textContent).toContain("3.2");
		expect(badge.textContent).not.toContain("4.1 Mbps Mbps");

		const target = screen.getByTestId("hud-bitrate-target");
		expect(target.textContent).toContain("Target");
		expect(target.textContent).toContain("4.1");
	});

	it("never says Live while the sender is dead: the red health word stands alone", () => {
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 4200 });
		state.health = "dead";
		render(HudBar);

		const trigger = document.querySelector("[data-hud-region]");
		expect(trigger?.textContent).not.toContain(m["hud.live"]());
		expect(trigger?.textContent).not.toContain(m["hud.idle"]());
		const badge = trigger?.querySelector("[aria-labelledby]") ?? trigger;
		const names = badge?.getAttribute("aria-labelledby")?.split(" ") ?? [];
		expect(
			names.map((id) => document.getElementById(id)?.textContent?.trim()),
		).toEqual([m["hud.healthDead"]()]);
	});

	it("relabels the heading 'Target' when no measurement is available", async () => {
		state.hud = makeHud({
			isStreaming: true,
			bitrateKbps: 4100,
			measuredBitrateKbps: null,
		});
		render(HudBar);

		expect(stripBitrate().getAttribute("data-measured")).toBeNull();
		expect(screen.queryByTestId("hud-bitrate-target")).toBeNull();

		const dialog = await openSheet();
		const row = within(dialog).getByTestId("hud-bitrate-row");
		expect(row.textContent).toContain("Target");
		expect(row.textContent).not.toContain("Bitrate");
	});

	it("a measured ZERO is reported as zero, never masked by the setpoint", () => {
		// The exact board fixture: setpoint steady at 4100, nothing on the wire.
		state.hud = makeHud({
			isStreaming: true,
			bitrateKbps: 4100,
			measuredBitrateKbps: 0,
		});
		render(HudBar);

		const badge = stripBitrate();
		expect(badge.getAttribute("data-measured")).toBe("true");
		// The HEADLINE leads with the measurement; 4100 may only appear after it,
		// inside the Target chip.
		expect(badge.textContent?.trim().startsWith("0")).toBe(true);
		expect(screen.getByTestId("hud-bitrate-target").textContent).toContain(
			"4.1",
		);
	});

	// The visual heading may read "Target", but a bare "Target: 4.1 Mbps" tells a
	// screen-reader user nothing about WHAT is targeted — and two e2e specs pin
	// the chip by its accessible name (`getByRole('img', {name: /bitrate/i})`).
	// The name therefore always leads with "Bitrate" and carries the distinction
	// as a qualifier.
	it("keeps 'Bitrate' in the accessible name even when the heading says Target", () => {
		state.hud = makeHud({
			isStreaming: true,
			bitrateKbps: 4100,
			measuredBitrateKbps: null,
		});
		render(HudBar);

		const label = stripBitrate().getAttribute("aria-label") ?? "";
		expect(label).toMatch(/^Bitrate:/);
		expect(label).toContain("Target");
	});

	it("does not call an absent value a Target", () => {
		state.hud = makeHud({ isStreaming: false });
		render(HudBar);

		const label = stripBitrate().getAttribute("aria-label") ?? "";
		expect(label).toMatch(/^Bitrate:/);
		expect(label).not.toContain("Target");
	});

	it("clears the measured figure on stop — never a rate from the last session", () => {
		state.hud = makeHud({
			isStreaming: false,
			bitrateKbps: null,
			measuredBitrateKbps: null,
		});
		render(HudBar);

		expect(stripBitrate().textContent?.trim()).toBe("—");
		expect(screen.queryByTestId("hud-bitrate-target")).toBeNull();
	});
});

describe("HudBar sheet — three explicit lifecycle states", () => {
	it("idle: subtitle data-state=idle, verdict says 'Idle', bitrate row is '—' (undimmed)", async () => {
		state.hud = makeHud({ isStreaming: false, bitrateKbps: null });
		render(HudBar);
		const dialog = await openSheet();

		expect(
			screen.getByTestId("hud-sheet-subtitle").getAttribute("data-state"),
		).toBe("idle");

		const verdict = within(dialog).getByTestId("stream-health-state");
		expect(verdict.textContent).toContain("Idle");
		// Exactly ONE status-wording node in the sheet.
		expect(within(dialog).getAllByText("Idle")).toHaveLength(1);

		const bitrateRow = within(dialog).getByTestId("hud-bitrate-row");
		expect(bitrateRow.textContent).toContain("—");
		expect(bitrateRow.className).not.toContain("opacity-50");
	});

	it("offline: subtitle data-state=offline, verdict says 'No signal' + last seen line", async () => {
		state.hud = makeHud({
			isStreaming: true,
			isFullyStale: true,
			bitrateKbps: 6000,
			isBitrateStale: true,
		});
		render(HudBar);
		const dialog = await openSheet();

		expect(
			screen.getByTestId("hud-sheet-subtitle").getAttribute("data-state"),
		).toBe("offline");

		const verdict = within(dialog).getByTestId("stream-health-state");
		expect(verdict.textContent).toContain("No signal");
		expect(within(dialog).getAllByText("No signal")).toHaveLength(1);
		expect(within(dialog).getByTestId("hud-last-seen")).toBeTruthy();

		const bitrateRow = within(dialog).getByTestId("hud-bitrate-row");
		expect(bitrateRow.textContent).toContain("—");
		expect(bitrateRow.className).not.toContain("opacity-50");
	});

	it("live: subtitle data-state=live, verdict is the health rollup (not a lifecycle word)", async () => {
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 6000 });
		state.health = "healthy";
		state.rollup = healthyRollup();
		render(HudBar);
		const dialog = await openSheet();

		expect(
			screen.getByTestId("hud-sheet-subtitle").getAttribute("data-state"),
		).toBe("live");

		const verdict = within(dialog).getByTestId("stream-health-state");
		expect(verdict.textContent).toContain("Healthy");
		expect(verdict.textContent).not.toContain("Idle");
		expect(verdict.textContent).not.toContain("No signal");
		// The health breakdown (process/frames/SRT/bond) is present while live.
		expect(within(dialog).getByTestId("stream-health-rollup")).toBeTruthy();
	});

	it("idle vs offline render DISTINCT sheet data-state attrs", async () => {
		state.hud = makeHud({ isStreaming: false });
		const first = render(HudBar);
		await openSheet();
		const idleState = screen
			.getByTestId("hud-sheet-subtitle")
			.getAttribute("data-state");
		first.unmount();

		state.hud = makeHud({ isStreaming: true, isFullyStale: true });
		render(HudBar);
		await openSheet();
		const offlineState = screen
			.getByTestId("hud-sheet-subtitle")
			.getAttribute("data-state");

		expect(idleState).toBe("idle");
		expect(offlineState).toBe("offline");
		expect(idleState).not.toBe(offlineState);
	});

	it("offline sheet has ZERO dimmed bitrate elements (no old opacity-50 stale-value pattern)", async () => {
		state.hud = makeHud({
			isStreaming: true,
			isFullyStale: true,
			bitrateKbps: 6000,
			isBitrateStale: true,
		});
		render(HudBar);
		const dialog = await openSheet();
		const dimmedWithNumber = Array.from(
			dialog.querySelectorAll<HTMLElement>(".opacity-50"),
		).filter((el) => /\d/.test(el.textContent ?? ""));
		expect(dimmedWithNumber).toHaveLength(0);
	});
});

describe("HudBar sheet reflow (Task 18) — one-glance order + trimmed compact strip", () => {
	it("bond constellation is ABSENT when idle, PRESENT when live", async () => {
		state.hud = makeHud({ isStreaming: false });
		const first = render(HudBar);
		const idleDialog = await openSheet();
		expect(within(idleDialog).queryByTestId("hud-constellation")).toBeNull();
		first.unmount();

		state.hud = makeHud({ isStreaming: true, bitrateKbps: 6000 });
		render(HudBar);
		const liveDialog = await openSheet();
		expect(within(liveDialog).getByTestId("hud-constellation")).toBeTruthy();
	});

	it("sheet exposes EXACTLY ONE inline sensors line (not three bordered rows)", async () => {
		state.hud = makeHud({ temperature: 42.5, voltage: 5.1, current: 1.5 });
		render(HudBar);
		const dialog = await openSheet();
		expect(within(dialog).getAllByTestId("hud-sensors-line")).toHaveLength(1);
	});

	it("voltage/current live in the SHEET only — the compact strip carries neither", () => {
		state.soc = { temp: 42, voltage: 5, current: 1, isStale: false };
		state.hud = makeHud({ temperature: 42, voltage: 5, current: 1 });
		render(HudBar);

		const strip = document.querySelector<HTMLElement>("[data-hud-region]");
		if (!strip) throw new Error("HUD strip not rendered");
		expect(strip.querySelector('[title="Voltage"]')).toBeNull();
		expect(strip.querySelector('[title="Current"]')).toBeNull();
		expect(strip.querySelector('[title="Temperature"]')).not.toBeNull();
	});
});

describe("HudBar health honesty (Todo 19) — idle dot + tri-state tiles", () => {
	function idleRollup(): HealthRollup {
		return {
			state: "idle",
			process: { alive: null },
			frames: { advancing: null, count: null },
			srt: { reconnecting: null, reconnectCount: 0 },
			bond: { linkCount: 0, activeLinks: 0 },
		};
	}

	it.each(["idle", "absent"] as const)(
		"recovers to Live with Unknown health when the rollup is %s",
		async (rollup) => {
			state.hud = throttledLiveHud();
			state.health = rollup === "idle" ? "idle" : "unknown";
			state.rollup = rollup === "idle" ? idleRollup() : null;
			stream.lifecycle = "reconciling";
			render(HudBar);
			const strip = within(compactStrip());
			expect(strip.getByRole("button", { name: "Unknown" })).toBeTruthy();
			stream.lifecycle = "streaming";
			selectStatusFields({ is_streaming: true }, receiveEvidence(), true);
			flushSync();
			expect(strip.getByTestId("stream-health").dataset.state).toBe("unknown");
			expect(strip.getByRole("button", { name: "Live Unknown" })).toBeTruthy();
			const sheet = within(await openSheet());
			expect(sheet.getByTestId("hud-sheet-subtitle").dataset.state).toBe(
				"live",
			);
			expect(sheet.getByTestId("stream-health-state").textContent?.trim()).toBe(
				"Unknown",
			);
			expect(sheet.getByTestId("hud-constellation")).toBeTruthy();
		},
	);

	it("keeps the frozen e-ink idle sample Unknown on Live until manual refresh", async () => {
		state.eink = true;
		state.hud = throttledLiveHud();
		stream.lifecycle = "reconciling";
		const sample = vi
			.spyOn(healthStore, "getStreamHealthRollup")
			.mockImplementation(() =>
				stream.lifecycle === "streaming" ? healthyRollup() : idleRollup(),
			);
		try {
			render(HudBar);
			const sheet = within(await openSheet());
			const verdict = sheet.getByTestId("stream-health-state");
			expect(verdict.textContent?.trim()).toBe("Unknown");
			stream.lifecycle = "streaming";
			selectStatusFields({ is_streaming: true }, receiveEvidence(), true);
			flushSync();
			expect(sheet.getByTestId("hud-sheet-subtitle").dataset.state).toBe(
				"live",
			);
			expect(verdict.textContent?.trim()).toBe("Unknown");
			expect(sheet.getByTestId("health-process").dataset.state).toBe("unknown");
			flushSync(requestDisplayRefresh);
			expect(verdict.textContent?.trim()).toBe("Healthy");
			expect(sheet.getByTestId("health-process").dataset.state).toBe("ok");
		} finally {
			sample.mockRestore();
			state.eink = false;
			resetDisplayRefresh();
			delete window.__ceraDisplayRefreshCount;
		}
	});

	it("idle renders a calm idle dot (data-state=idle), never the dead cross", () => {
		state.health = "idle";
		state.hud = makeHud({ isStreaming: false });
		render(HudBar);
		const dot = screen.getByTestId("stream-health");
		expect(dot.getAttribute("data-state")).toBe("idle");
		expect(dot.getAttribute("data-state")).not.toBe("dead");
		expect(dot.textContent).toContain("Idle");
	});

	it("hides the duplicate idle verdict only on the phone strip", () => {
		state.health = "idle";
		state.hud = makeHud({ isStreaming: false });
		render(HudBar);
		expect(classesOf(screen.getByTestId("stream-health"))).toContain(
			"max-sm:hidden",
		);
		const trigger = compactStrip().querySelector("button");
		expect(trigger?.getAttribute("aria-labelledby")?.split(" ")).toHaveLength(
			1,
		);
	});

	it("idle rollup tiles render the unknown tri-state, not 'stalled'/'not running'", async () => {
		state.health = "idle";
		state.rollup = idleRollup();
		state.hud = makeHud({ isStreaming: true });
		render(HudBar);
		const dialog = await openSheet();
		expect(
			within(dialog).getByTestId("health-process").getAttribute("data-state"),
		).toBe("unknown");
		expect(
			within(dialog).getByTestId("health-frames").getAttribute("data-state"),
		).toBe("unknown");
		expect(
			within(dialog).getByTestId("health-srt").getAttribute("data-state"),
		).toBe("unknown");
	});

	it("srt tile renders each tri-state input distinctly (false=ok, true=bad, null=unknown)", async () => {
		const cases: Array<[boolean | null, string]> = [
			[false, "ok"],
			[true, "bad"],
			[null, "unknown"],
		];
		for (const [reconnecting, expected] of cases) {
			state.health = "healthy";
			state.rollup = {
				...healthyRollup(),
				srt: { reconnecting, reconnectCount: 0 },
			};
			state.hud = makeHud({ isStreaming: true, bitrateKbps: 6000 });
			const view = render(HudBar);
			const dialog = await openSheet();
			expect(
				within(dialog).getByTestId("health-srt").getAttribute("data-state"),
			).toBe(expected);
			view.unmount();
		}
	});
});

// ── design-pass 26 ───────────────────────────────────────────────────────────
// The compact strip's three refinements: a middot instead of a slash between
// two bitrates, the health reason readable at EVERY width, and the four-fact
// budget pinned by a gate rather than by a paragraph.

describe("HudBar strip — the ceiling is separated by a middot, never a slash", () => {
	it("renders the configured ceiling with no '/' anywhere in the chip", () => {
		state.hud = throttledLiveHud();
		render(HudBar);

		const limit = screen.getByTestId("hud-bitrate-limit");
		expect(limit.textContent).toContain("6");
		expect(limit.textContent).not.toContain("/");
		expect(stripBitrate().textContent).not.toContain("/");
	});

	it("separates it with an aria-hidden middot, so the ceiling is not read twice", () => {
		state.hud = throttledLiveHud();
		render(HudBar);

		const separator =
			screen.getByTestId("hud-bitrate-limit").previousElementSibling;
		expect(separator?.textContent?.trim()).toBe("·");
		expect(separator?.getAttribute("aria-hidden")).toBe("true");
	});

	it("keeps the ceiling NAMED in the accessible name, so the middot costs no meaning", () => {
		state.hud = throttledLiveHud();
		render(HudBar);

		const label = stripBitrate().getAttribute("aria-label") ?? "";
		expect(label).toContain("Configured limit");
		expect(label).toContain("Target");
	});
});

describe("HudBar strip — the health reason is visible at EVERY width", () => {
	it("carries no `hidden` class, so a 375px-class render still states the cause", () => {
		state.health = "degraded";
		state.rollup = degradedRollup();
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 4100 });
		render(HudBar);

		const reason = screen.getByTestId("stream-health-reason");
		expect(reason.textContent).toContain("No frames advancing");

		const classes = classesOf(reason);
		expect(classes).not.toContain("hidden");
		// The retired mechanism: `hidden sm:inline` withheld the cause below `sm`,
		// leaving a verdict a narrow-viewport operator could not explain.
		expect(classes).not.toContain("sm:inline");
	});

	it("stacks it UNDER the badge below `sm` and returns it inline from `sm` up", () => {
		state.health = "degraded";
		state.rollup = degradedRollup();
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 4100 });
		render(HudBar);

		const cluster = screen.getByTestId("stream-health-reason").parentElement;
		if (cluster === null)
			throw new Error("reason is not inside the lead cluster");

		const clusterClasses = classesOf(cluster);
		expect(clusterClasses).toContain("flex-col");
		expect(clusterClasses).toContain("sm:flex-row");
		// The lifecycle badge and the health verdict share the row ABOVE it.
		expect(cluster.contains(screen.getByTestId("stream-health"))).toBe(true);
	});

	it("keeps the second line inside the strip's own box — the dock never grows", () => {
		state.health = "degraded";
		state.rollup = degradedRollup();
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 4100 });
		render(HudBar);

		// jsdom lays nothing out, so the h-12 ceiling is asserted as the MECHANISM
		// that keeps `--mobile-dock-height` honest; the rendered geometry is
		// measured in tests/e2e/visual/hud-sheet.visual.spec.ts at 375x812.
		expect(classesOf(compactStrip())).toContain("h-12");
	});

	it("a healthy rollup states no cause at all — absence renders as absence", () => {
		state.health = "healthy";
		state.rollup = healthyRollup();
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 4100 });
		render(HudBar);

		expect(screen.queryByTestId("stream-health-reason")).toBeNull();
	});
});

describe("HudBar strip — the FOUR-fact budget is locked", () => {
	it("idle: the bitrate is the only hud- fact on the strip", () => {
		state.hud = makeHud({ isStreaming: false });
		render(HudBar);

		expect(stripHudTestIds()).toEqual(["hud-bitrate"]);
	});

	it("live, measured and throttled: exactly the documented bitrate qualifiers, no fifth", () => {
		state.hud = throttledLiveHud();
		render(HudBar);

		expect(stripHudTestIds()).toEqual([...STRIP_HUD_TESTIDS]);
	});

	it("the four facts are the badge, the verdict, the bitrate and ONE temp chip", () => {
		state.soc = { temp: 42, voltage: 5, current: 1, isStale: false };
		state.hud = throttledLiveHud();
		render(HudBar);

		const strip = compactStrip();
		// The FACT is the `role="img"` chip; the inner value node repeats the title
		// as its own tooltip, so a bare title query counts one chip twice.
		expect(
			strip.querySelectorAll('[role="img"][title="Temperature"]'),
		).toHaveLength(1);
		expect(strip.querySelector('[data-testid="stream-health"]')).not.toBeNull();
		expect(strip.querySelector('[data-testid="hud-bitrate"]')).not.toBeNull();
		// Never the server target, never the encoder — both have richer owners
		// elsewhere and either one would be the fifth fact. `hud-bitrate-target`
		// is a qualifier ON the bitrate fact, not a target of its own.
		expect(
			[...strip.querySelectorAll<HTMLElement>("[data-testid]")]
				.map((el) => el.getAttribute("data-testid") ?? "")
				.filter((id) => /encoder|server/.test(id)),
		).toEqual([]);
	});

	it("the two live regions sit OUTSIDE the strip, so they cannot pad the budget", () => {
		state.hud = makeHud({ isStreaming: false });
		render(HudBar);

		const strip = compactStrip();
		for (const id of ["hud-telemetry-status", "hud-transition-status"]) {
			const region = screen.getByTestId(id);
			expect(region).toBeTruthy();
			expect(strip.contains(region)).toBe(false);
		}
	});
});

describe("HudBar strip — narrow widths keep the verdict and the bitrate apart", () => {
	// jsdom lays nothing out; the rendered geometry is measured at 320–1024 px in
	// tests/e2e/hud-narrow-strip.spec.ts. These lock the mechanisms it relies on.
	it("lets only the health label give way; the badge and the bitrate never shrink", () => {
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 12500 });
		state.health = "degraded";
		render(HudBar);

		const verdict = classesOf(screen.getByTestId("stream-verdict"));
		expect(verdict).toContain("min-w-0");
		expect(verdict).not.toContain("shrink-0");
		const badge = document.querySelector<HTMLElement>('[id$="-lifecycle"]');
		if (!badge) throw Error("missing lead badge");
		expect(classesOf(badge)).toContain("shrink-0");
		const label = document.querySelector<HTMLElement>('[id$="-health"]');
		if (!label) throw Error("missing health label");
		expect(classesOf(label)).toEqual(
			expect.arrayContaining(["min-w-0", "truncate"]),
		);
		expect(classesOf(screen.getByTestId("stream-health"))).toContain("min-w-0");
		expect(classesOf(stripBitrate())).toContain("shrink-0");
	});

	it("caps the health reason at every width, not only below `sm`", () => {
		state.health = "degraded";
		state.rollup = degradedRollup(
			"A long explanation of why the video frames have stopped advancing",
		);
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 12500 });
		render(HudBar);

		const classes = classesOf(screen.getByTestId("stream-health-reason"));
		expect(classes).toContain("max-w-[9rem]");
		expect(classes).toContain("truncate");
		expect(classes).not.toContain("sm:max-w-none");
	});

	it("shows only the headline below `sm`; target and limit stay in the accessible name", () => {
		state.hud = throttledLiveHud();
		render(HudBar);

		for (const id of ["hud-bitrate-target", "hud-bitrate-limit"]) {
			const classes = classesOf(screen.getByTestId(id));
			expect(classes).toContain("hidden");
			expect(classes).toContain("sm:inline");
		}
		const name = stripBitrate().getAttribute("aria-label") ?? "";
		expect(name).toContain("4.1 Mbps");
		expect(name).toContain("6 Mbps");
	});
});

describe("HUD strip trims", () => {
	const healthWord = () =>
		document.querySelector<HTMLElement>('[id$="-health"]');

	const sixLinks = () =>
		Array.from(
			{ length: 6 },
			(_, linkIndex): LinkSignal => ({
				id: `wwan${linkIndex}`,
				type: "modem",
				linkIndex,
				signal: 75,
				label: `Modem ${linkIndex + 1}`,
				isConnected: true,
				isStale: false,
				throughputKbps: 0,
				rateTxKbps: 0,
				rateRxKbps: 0,
				enabled: true,
				connectionState: "connected",
			}),
		);

	it.each([
		["healthy", "Healthy"],
		["unknown", "Unknown"],
	] as const)(
		"uses the icon with an accessible label for a live %s verdict on phones",
		(health, word) => {
			state.health = health;
			state.hud = makeHud({ isStreaming: true, bitrateKbps: 4100 });
			render(HudBar);
			const indicator = screen.getByTestId("stream-health");
			expect(indicator.title).toContain(word);
			expect(indicator.querySelector("svg")).not.toBeNull();
			expect(classesOf(healthWord() as HTMLElement)).toContain(
				"max-sm:sr-only",
			);
			expect(healthWord()?.textContent).toBe(word);
		},
	);

	it.each([
		["degraded", true],
		["dead", true],
		["degraded", false],
		["dead", false],
	] as const)("shows the word for a %s verdict (live: %s)", (health, live) => {
		state.health = health;
		state.hud = makeHud({ isStreaming: live, bitrateKbps: 4100 });
		render(HudBar);
		const word = healthWord();
		if (!word) throw Error("missing health word");
		expect(classesOf(word)).not.toContain("sr-only");
		expect(classesOf(word)).not.toContain("max-sm:sr-only");
		expect(classesOf(word)).toContain("truncate");
	});

	it.each([
		[19900, "19.9 Mbps"],
		[850, "850 kbps"],
		[4000, "4 Mbps"],
		[20, "20 kbps"],
		[49, "49 kbps"],
		[50, "50 kbps"],
		[0, "0 kbps"],
	] as const)("renders both the value and unit for %i kbps", (kbps, full) => {
		state.hud = makeHud({ isStreaming: true, bitrateKbps: kbps });
		render(HudBar);
		const chip = stripBitrate();
		expect(chip.textContent?.trim()).toBe(full);
		expect(chip.querySelector("svg")).toBeNull();
		expect(chip.getAttribute("aria-label")).toContain(full);
	});

	it("shows no arrow while there is no bitrate", () => {
		state.hud = makeHud({ isStreaming: false });
		render(HudBar);
		expect(stripBitrate().querySelector("svg")).toBeNull();
		expect(stripBitrate().textContent?.trim()).toBe("—");
	});

	it("shows the temperature on phones without the unit", () => {
		state.soc = { temp: 45.5, voltage: null, current: null, isStale: false };
		state.hud = makeHud({ isStreaming: true, temperature: 45.5 });
		render(HudBar);
		const chip = compactStrip().querySelector<HTMLElement>(
			'[role="img"][title="Temperature"]',
		);
		if (!chip) throw Error("missing temperature chip");
		expect(chip.querySelector(".sm\\:hidden")?.textContent).toBe("45.5°");
		const long = chip.querySelector<HTMLElement>(".sm\\:inline");
		expect(long?.textContent).toBe("45.5 °C");
		expect(classesOf(long as HTMLElement)).toContain("hidden");
		expect(chip.getAttribute("aria-label")).toContain("°C");
	});

	it("counts the link badges that do not fit and hides them from the compact list", async () => {
		state.hud = makeHud({
			isStreaming: true,
			bitrateKbps: 4100,
			links: sixLinks(),
		});
		const rect = (top: number, width: number) =>
			({
				top,
				width,
				left: 0,
				right: width,
				bottom: top + 16,
				height: 16,
				x: 0,
				y: top,
				toJSON() {},
			}) as DOMRect;
		const spy = vi
			.spyOn(HTMLElement.prototype, "getBoundingClientRect")
			.mockImplementation(function (this: HTMLElement) {
				if (this.dataset.testid === "strip-links-area") return rect(0, 80);
				if (this.dataset.linkBadge !== undefined) return rect(0, 30);
				if (
					this.getAttribute("aria-hidden") === "true" &&
					this.textContent === "+6"
				)
					return rect(0, 14);
				return rect(0, 0);
			});
		try {
			render(HudBar);
			const total = compactStrip().querySelectorAll("[data-link-badge]").length;
			expect(total).toBe(6);
			// 80 px less the count's 14 leaves room for two 30 px badges.
			const chip = await screen.findByTestId("strip-links-more");
			expect(chip.textContent?.trim()).toBe("+4");
			expect(chip.getAttribute("aria-label")).toBe("Links not shown: 4");
			expect(chip.getAttribute("role")).toBe("img");
			expect(chip.getAttribute("dir")).toBe("ltr");
			expect(chip.style.width).toBe("14px");
			// The badges past the count are invisible, so the compact list names
			// only the two that show before "Links not shown: 4".
			const badges = [
				...compactStrip().querySelectorAll<HTMLElement>("[data-link-badge]"),
			];
			expect(badges.map((b) => b.classList.contains("invisible"))).toEqual([
				false,
				false,
				true,
				true,
				true,
				true,
			]);
			// While badges are hidden the area keeps the count's room.
			expect(screen.getByTestId("strip-links-area").style.minWidth).toBe(
				"14px",
			);
		} finally {
			spy.mockRestore();
		}
	});

	it("drops the count once a resize makes room, and measures nothing after unmount", async () => {
		const observers: { cb: () => void; targets: Element[]; off: boolean }[] =
			[];
		class FakeResizeObserver {
			own: (typeof observers)[number];
			constructor(cb: () => void) {
				this.own = { cb, targets: [], off: false };
				observers.push(this.own);
			}
			observe(el: Element) {
				this.own.targets.push(el);
			}
			unobserve() {}
			disconnect() {
				this.own.off = true;
			}
		}
		vi.stubGlobal("ResizeObserver", FakeResizeObserver);
		const observed = () =>
			observers.filter((o) =>
				o.targets.some(
					(t) => (t as HTMLElement).dataset.testid === "strip-links-area",
				),
			);
		let areaWidth = 80;
		const spy = vi
			.spyOn(HTMLElement.prototype, "getBoundingClientRect")
			.mockImplementation(function (this: HTMLElement) {
				const isArea = this.dataset.testid === "strip-links-area";
				const width = isArea
					? areaWidth
					: this.dataset.linkBadge !== undefined
						? 30
						: 0;
				return { width, height: 16 } as DOMRect;
			});
		const namedBadges = () =>
			[
				...compactStrip().querySelectorAll<HTMLElement>("[data-link-badge]"),
			].filter((b) => !b.classList.contains("invisible")).length;
		try {
			state.hud = makeHud({
				isStreaming: true,
				bitrateKbps: 4100,
				links: sixLinks(),
			});
			const view = render(HudBar);
			const chip = await screen.findByTestId("strip-links-more");
			expect(chip.getAttribute("aria-label")).toBe("Links not shown: 4");
			expect(namedBadges()).toBe(2);

			areaWidth = 400;
			for (const o of observed()) o.cb();
			await waitFor(() =>
				expect(screen.queryByTestId("strip-links-more")).toBeNull(),
			);
			expect(namedBadges()).toBe(6);
			view.unmount();
			expect(observed().every((o) => o.off)).toBe(true);

			// Torn down before its first measurement: nothing left to observe.
			const before = observed().length;
			render(HudBar).unmount();
			await Promise.resolve();
			await new Promise((r) => setTimeout(r, 0));
			expect(observed()).toHaveLength(before);
		} finally {
			spy.mockRestore();
			vi.unstubAllGlobals();
		}
	});

	it("shows the no-data label instead of a count when there are no links", () => {
		state.hud = makeHud({ isStreaming: true, bitrateKbps: 4100 });
		render(HudBar);
		expect(screen.getByTestId("strip-links").textContent?.trim()).toBe(
			"No data",
		);
		expect(screen.queryByTestId("strip-links-more")).toBeNull();
	});
});

describe("stream-health info button in the status sheet", () => {
	beforeEach(() => {
		// The floating layer measures itself; jsdom has no ResizeObserver.
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		return () => vi.unstubAllGlobals();
	});

	it("stays closed when the sheet's opening focus lands on it", async () => {
		render(HudBar);
		const info = within(await openSheet()).getByTestId("stream-health-info");
		info.focus();
		await fireEvent.focus(info);
		expect(document.activeElement).toBe(info);
		expect(screen.queryByText(/Encoder process not running/)).toBeNull();
		expect(info.getAttribute("aria-expanded")).toBe("false");
	});

	it("opens on a tap or click", async () => {
		render(HudBar);
		const info = within(await openSheet()).getByTestId("stream-health-info");
		await fireEvent.click(info);
		expect(await screen.findByText(/Encoder process not running/)).toBeTruthy();
	});

	it("opens on Enter, names the panel and closes on Escape", async () => {
		render(HudBar);
		const info = within(await openSheet()).getByTestId("stream-health-info");
		info.focus();
		await fireEvent.keyDown(info, { key: "Enter" });
		const panel = await screen.findByRole("dialog", { name: "Stream health" });
		expect(panel.textContent).toContain("Encoder process not running");
		await fireEvent.keyDown(panel, { key: "Escape" });
		await waitFor(() =>
			expect(screen.queryByText(/Encoder process not running/)).toBeNull(),
		);
	});

	it("lays the panel out right to left in Arabic", async () => {
		setLocale("ar");
		try {
			render(HudBar);
			const info = within(await openSheet()).getByTestId("stream-health-info");
			await fireEvent.click(info);
			const panel = await screen.findByRole("dialog", {
				name: info.getAttribute("aria-label") ?? "",
			});
			expect(panel.closest("[dir]")?.getAttribute("dir")).toBe("rtl");
		} finally {
			setLocale("en");
		}
	});
});
