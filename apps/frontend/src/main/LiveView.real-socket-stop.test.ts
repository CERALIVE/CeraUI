// @vitest-environment jsdom
/**
 * A reply to an earlier Stop never settles a later Stop's claim (FIX-16-F4,
 * PRE4-C C4-2), proven over the ACTUAL transport: the real `rpc` proxy and
 * `RPCClient` on a scripted WebSocket, the real subscription store with its
 * reconnect re-authentication and hydrate, the session epoch, the optimism and
 * async-operation stores, and LiveView with its real cockpits, band and header.
 * Every reply is delivered by its own request id; every timer is Vitest's fake
 * clock. Only the static device getters and heavy leaves are scripted.
 *
 * Two setup traps of the review's harness are avoided on purpose: only
 * `initSubscriptions()` opens the socket (a second `connect()` while one is
 * open is a connection-ownership violation), and the async-operation sweep is
 * created AFTER the fake clock, or its 15 s valve would run on real time.
 */
import {
	COMPOSITION_FEATURE,
	type LinkTelemetryMessage,
	type ModemList,
	type StatusResponse,
	streamingSetConfigInputSchema,
	type UplinksMessage,
} from "@ceraui/rpc/schemas";
import {
	fireEvent,
	getByTestId,
	queryByTestId,
	render,
	within,
} from "@testing-library/svelte";
import { flushSync } from "svelte";
import { toast } from "svelte-sonner";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { recordOperationPhases } from "../tests/fixtures/operation-phase-log.svelte";
import {
	band,
	button,
	controls,
	endLiveStream,
	FAILED,
	header,
	installJsdomShims,
	OPERATION_KEY as KEY,
	NOT_CONFIRMED,
	openLiveStopConfirmation,
	stopUnconfirmedStream,
} from "../tests/fixtures/real-cockpit-harness";
import {
	answer,
	CAPABLE,
	deviceDetails,
	dropLink,
	elapse,
	FakeWebSocket,
	flush,
	outstanding,
	reject,
	restoreLink,
	SETTINGS,
	type SentRequest,
	sentCount,
	socket,
} from "../tests/helpers/update-device";

const session = vi.hoisted(() => ({
	authenticated: false,
	realStartInputs: false,
}));
const device = vi.hoisted(() => ({
	composition: false,
	engineUnavailable: false,
	usePushedConfig: false,
}));

vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("svelte-sonner", () => ({
	toast: {
		error: vi.fn(),
		success: vi.fn(),
		info: vi.fn(),
		warning: vi.fn(),
		dismiss: vi.fn(),
	},
}));
vi.mock("$lib/rpc/subscriptions.svelte", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("$lib/rpc/subscriptions.svelte")>();
	const fixture = await (
		await import("../tests/fixtures/real-store-live")
	).deviceGettersMock(original);
	return {
		...fixture,
		getConfigChange: original.getConfigChange,
		getLinkTelemetry: original.getLinkTelemetry,
		getConfig: (current?: boolean) =>
			(session.realStartInputs || device.usePushedConfig
				? original
				: fixture
			).getConfig(current),
		getCapabilities: (current?: boolean) =>
			device.engineUnavailable
				? { engineUnavailable: true }
				: device.composition
					? { encoder: {}, features: [COMPOSITION_FEATURE] }
					: (session.realStartInputs ? original : fixture).getCapabilities(
							current,
						),
		getNetif: (current?: boolean) =>
			(session.realStartInputs ? original : fixture).getNetif(current),
		getSources: (current?: boolean) =>
			(session.realStartInputs ? original : fixture).getSources(current),
		getIsConnected: () =>
			(session.realStartInputs ? original : fixture).getIsConnected(),
	};
});
vi.mock("$lib/stores/auth-status.svelte", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/stores/auth-status.svelte")>()),
	authStatusStore: {
		get value() {
			return session.authenticated;
		},
	},
}));
vi.mock("$lib/helpers/NetworkHelper", () => ({
	generateDeviceAccessQr: vi.fn(async () => ""),
}));
vi.mock("$lib/helpers/NavigationHelper", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/helpers/NavigationHelper")>()),
	setupHashNavigation: () => () => undefined,
}));
vi.mock("$lib/i18n/namespace-activation", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/i18n/namespace-activation")>()),
	areDestinationNamespacesLoaded: () => true,
	ensureDestinationNamespaces: async () => undefined,
}));
vi.mock("$lib/stores/navigation.svelte", async (importOriginal) => {
	const feed = await import("./navigation/__fixtures__/navigation-feed.svelte");
	const readable = <T>(value: T) => ({
		subscribe: (run: (value: T) => void) => {
			run(value);
			return () => undefined;
		},
	});
	return {
		...(await importOriginal<typeof import("$lib/stores/navigation.svelte")>()),
		getCurrentNavigation: feed.getCurrentNavigationFeed,
		isNavigationTransitioning: readable(false),
		navigationError: readable(null),
		transitionDirection: readable("forward" as const),
	};
});
const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("$lib/components/preview/PreviewCanvas.svelte", noop);
vi.mock("$lib/components/custom/ComingSoon.svelte", noop);
vi.mock("$main/live/CapabilityTierBanner.svelte", noop);
vi.mock("$main/dialogs/ServerDialog.svelte", noop);
vi.mock("$main/dialogs/AudioDialog.svelte", noop);
vi.mock("$main/dialogs/EncoderDialog.svelte", noop);
vi.mock("$lib/components/ui/sonner", async () => ({
	Toaster: (await import("../tests/fixtures/Noop.svelte")).default,
}));

import {
	destroyAsyncOperations,
	getOperationPhase,
	initAsyncOperations,
} from "../lib/rpc/async-operation.svelte";
import { rpcClient } from "../lib/rpc/client";
import { pullStatusEvidence } from "../lib/rpc/pulled-status";
import { RPC_CALL_TIMEOUT_MS } from "../lib/rpc/rpc-timeouts";
import { getRestoredSessions } from "../lib/rpc/session-epoch.svelte";
import {
	destroyStreamingOptimism,
	getStreamingAttemptGeneration,
	getStreamingOptimismState,
	getStreamingStopReason,
} from "../lib/rpc/streaming-optimism.svelte";
import {
	getStatus,
	ingestPulledStatus,
	initSubscriptions,
	receivePulledStatus,
	resetState,
} from "../lib/rpc/subscriptions.svelte";
import { clearNotifications } from "../lib/stores/notifications.svelte";
import { sendCompositionWrite } from "../lib/streaming/compositionWrites.svelte";
import { dispatchStart } from "../lib/streaming/dispatch-start";
import {
	clearStartRecoveryUnknown,
	latestStopOwner,
	noteLostStartReply,
	noteStartRecoveryUnknown,
	operatorStopUnresolved,
	startRecoveryUnknown,
} from "../lib/streaming/unresolved-stream-actions.svelte";
import Noop from "../tests/fixtures/Noop.svelte";
import { en } from "../tests/helpers/catalog";
import UpdatesDialog from "./dialogs/UpdatesDialog.svelte";
import LiveView from "./LiveView.svelte";
import LayoutToastHost from "./layout/LayoutToastHost.svelte";
import {
	publishNavigation,
	resetNavigationFeed,
} from "./navigation/__fixtures__/navigation-feed.svelte";
import NavigationRenderer from "./navigation/NavigationRenderer.svelte";

const STOP_AND_START = [
	{ label: "Stop Stream", disabled: false },
	{ label: "Start Stream", disabled: true },
];

const F7_WIFI = {
	"0": { ifname: "wlan0", conn: "test-net", hw: "radio", saved: {} },
};
const F7_MODEMS = {
	"0": {
		ifname: "wwan0",
		name: "Test modem",
		network_type: { supported: ["4G"], active: "4G" },
	},
};
const STOPPING_AND_START = [
	{ label: "Stopping...", disabled: true },
	{ label: "Start Stream", disabled: true },
];

// biome-ignore lint/complexity/useLiteralKeys: test-only private transport seam
const realGetUrl = rpcClient["getUrl"];
const realWebSocket = globalThis.WebSocket;
let jitter: { mockRestore(): void } | undefined;

/** The device pushes a status frame over the open socket. */
function deliverStatus(frame: Record<string, unknown>): void {
	socket().deliver({ status: frame });
	flushSync();
}

describe("Live sender labels over the device socket", () => {
	const wifi = { "1": { ifname: "eth9", conn: "", hw: "", saved: {} } };
	const netif = {
		eth9: { ip: "192.0.2.9", enabled: true, tp: 0, ethRole: "uplink" },
		eth10: { ip: "192.0.2.10", enabled: true, tp: 0, ethRole: "uplink" },
	};
	const primary = {
		service_active: true,
		url: "rtmp://192.0.2.9:1935/publish/live",
	};
	const frame = (id: string, rtt_ms: number): LinkTelemetryMessage => ({
		links: (id === "two-ports" ? ["eth9", "eth10"] : ["eth9"]).map(
			(iface, index) => ({
				iface,
				link_id: `${id}-${index}`,
				conn_id: String(index),
				stale: false,
				rtt_ms,
				nak_count: 0,
				weight_percent: index === 0 ? 70 : 30,
			}),
		),
	});
	const names = (container: HTMLElement) =>
		[...container.querySelectorAll("[data-link-name]")].map(
			(row) => row.textContent,
		);
	const health = (at = Date.now()): UplinksMessage =>
		["eth9", "eth10"].map((iface) => ({
			iface,
			kind: "ethernet",
			state: "up",
			weight: 100,
			lastTransition: at,
			staleAt: at + 10_000,
			probes: { successes: 0, failures: 0 },
			signals: { activeAt: at },
		}));
	function deliverHealth(uplinks: UplinksMessage): void {
		socket().deliver({ uplinks });
		flushSync();
	}
	const start = (
		linkTelemetry: LinkTelemetryMessage,
		network_ingest: unknown,
	) => {
		session.realStartInputs = true;
		const { container } = render(LiveView);
		socket().deliver({ netif });
		deliverStatus({
			is_streaming: true,
			stream_lifecycle: "streaming",
			linkTelemetry,
			wifi: {},
			network_ingest,
		});
		return container;
	};

	it.each([
		{
			scenario: "only the primary port has a listener",
			ingest: { rtmp: primary, srt: null },
		},
		{
			scenario: "ingest paths are disabled",
			ingest: { rtmp: { ...primary, operator_disabled: true }, srt: null },
		},
		{ scenario: "ingest paths are absent", ingest: null },
	])("names both measured wired ports when $scenario", ({ ingest }) => {
		const container = start(frame("two-ports", 20), ingest);
		deliverHealth(health());
		expect(names(container)).toEqual(["Ethernet 10", "Ethernet 11"]);
		deliverStatus({ linkTelemetry: frame("two-ports", 21) });
		expect(names(container)).toEqual(["Ethernet 10", "Ethernet 11"]);
	});

	it("does not let an old listener on the same address pin a new radio to Ethernet", () => {
		const cached = health();
		deliverHealth(cached);
		const container = start(frame("new-radio", 20), {
			rtmp: primary,
			srt: null,
		});
		deliverHealth(
			cached.map((row) =>
				row.iface === "eth9"
					? row
					: {
							...row,
							signals: { activeAt: Date.now() + 1 },
						},
			),
		);
		expect(names(container)).toEqual(["Link · eth9"]);
		deliverStatus({
			wifi,
			network_ingest: null,
			linkTelemetry: frame("new-radio", 21),
		});
		expect(names(container)).toEqual(["Wi-Fi 1"]);
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		expect(
			container.querySelector("[data-session-link-name]")?.textContent,
		).toBe("Link · eth9");
	});

	it("withdraws expired live Ethernet names and never records health as sender kind", () => {
		const container = start(frame("two-ports", 20), null);
		const now = Date.now();
		const report = health(now);
		deliverHealth(
			report.map((row) =>
				row.iface === "eth9"
					? row
					: {
							...row,
							state: "down",
							reason: "definitive_loss",
							weight: 0,
						},
			),
		);
		expect(names(container)).toEqual(["Ethernet 10", "Link · eth10"]);
		flushSync(() => vi.advanceTimersByTime(10_000));
		expect(names(container)).toEqual(["Link · eth9", "Link · eth10"]);
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		expect(
			[...container.querySelectorAll("[data-session-link-name]")].map(
				(row) => row.textContent,
			),
		).toEqual(["Link · eth9", "Link · eth10"]);
	});

	it("reprojects a roster-only arrival without recording another sender sample", () => {
		const measured = frame("new-radio", 20);
		const container = start(measured, null);
		deliverStatus({ wifi, linkTelemetry: measured });
		expect(names(container)).toEqual(["Wi-Fi 1"]);
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		expect(
			container.querySelector("[data-session-link-name]")?.textContent,
		).toBe("Link · eth9");
		expect(
			container
				.querySelector('[data-testid="ingest-stats"] h2 + span')
				?.textContent?.trim(),
		).toBe("1 sample");
	});
});

// Historical watchdog/Stop races still exist below UI admission. Start the
// second generation at the production dispatch boundary, not a disabled button.
function dispatchOverlappingStart(): void {
	void dispatchStart(() => ({
		source: "cam-1",
		pipeline: "cam-1-pipe",
		relay_server: "fra",
	}));
}

async function settle(): Promise<void> {
	await flush();
	flushSync();
}

beforeAll(() => {
	installJsdomShims(vi.fn());
});

beforeEach(() => {
	device.composition = false;
	device.engineUnavailable = false;
	device.usePushedConfig = false;
	vi.useFakeTimers();
	session.realStartInputs = false;
	// The reconnect backoff's jitter is the only randomness on this path.
	jitter = vi.spyOn(Math, "random").mockReturnValue(0.5);
	FakeWebSocket.current = undefined;
	FakeWebSocket.log.length = 0;
	globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
	// biome-ignore lint/complexity/useLiteralKeys: test-only private transport seam
	rpcClient["getUrl"] = () => "ws://device.test/ws";
	localStorage.setItem("auth", "token-abc");
	resetState();
	resetNavigationFeed();
	initAsyncOperations();
	getStreamingOptimismState();
	flushSync();
	session.authenticated = false;
	initSubscriptions();
	// Later tests of this file: the store is already initialised and its one
	// client was disconnected by the previous teardown, so it reopens here.
	if (FakeWebSocket.current === undefined) rpcClient.connect();
	socket().readyState = FakeWebSocket.OPEN;
	socket().onopen?.();
	session.authenticated = true;
	flushSync();
	deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
});

afterEach(() => {
	rpcClient.disconnect();
	destroyAsyncOperations();
	destroyStreamingOptimism();
	// biome-ignore lint/complexity/useLiteralKeys: test-only private transport seam
	rpcClient["getUrl"] = realGetUrl;
	globalThis.WebSocket = realWebSocket;
	jitter?.mockRestore();
	vi.useRealTimers();
	localStorage.clear();
	document.body.innerHTML = "";
});

it("retiring a legacy Apply clears Applying and frees the next stream's controls in the same tab", async () => {
	device.composition = true;
	device.usePushedConfig = true;
	socket().deliver({
		config: {
			source: "cam-1",
			pipeline: "cam-1-pipe",
			relay_server: "fra",
			composition: {
				secondary_input_id: "/dev/cam-2",
				layout: "pip-top-right",
				alpha: 0.5,
			},
		},
	});
	const { container } = render(LiveView);
	const applying = () => queryByTestId(container, "config-change-applying");
	const audio = () =>
		within(getByTestId(container, "live-cockpit")).queryByRole("button", {
			name: "Audio Settings",
		});
	const layout = () =>
		getByTestId(container, "composition-layout-pbp-left-right");
	deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
	await settle();
	expect(audio()?.hasAttribute("disabled")).toBe(false);
	expect(layout().hasAttribute("disabled")).toBe(false);

	const legacy = "legacy-1-old-apply";
	const retirement = {
		"config-change": { attemptId: legacy, phase: "retired" },
	};
	socket().deliver({
		"config-change": { attemptId: legacy, phase: "applying" },
	});
	await settle();
	expect(applying()).not.toBeNull();
	expect(audio()).toBeNull();
	expect(layout().hasAttribute("disabled")).toBe(true);

	await endLiveStream(container);
	await settle();
	socket().deliver(retirement);
	deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
	answer("streaming.stop", { result: "stopped", success: true });
	await settle();
	await fireEvent.click(button(container, "Done"));
	await settle();
	await fireEvent.click(button(container, "Start Stream"));
	await settle();
	answer("streaming.start", { success: true });
	deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
	await settle();
	expect(applying()).toBeNull();
	expect(audio()?.hasAttribute("disabled")).toBe(false);
	expect(layout().hasAttribute("disabled")).toBe(false);
	await fireEvent.click(layout());
	await settle();
	expect(sentCount("streaming.setConfig")).toBe(1);
	answer("streaming.setConfig", {
		success: true,
		configChange: { result: "applied", attemptId: "layout-apply" },
	});
	await settle();

	socket().deliver({
		"config-change": { attemptId: "new-apply", phase: "applying" },
	});
	socket().deliver(retirement);
	await settle();
	expect(applying()).not.toBeNull();
	expect(layout().hasAttribute("disabled")).toBe(true);
});

it("lost Apply: a retained live flag keeps Stop, not a claim about the stream", async () => {
	const { container } = render(LiveView);
	const audio = () =>
		within(getByTestId(container, "live-cockpit")).queryByRole("button", {
			name: "Audio Settings",
		});
	deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
	await settle();
	expect(header(container)).toContain("Streaming");
	expect(container.textContent).toContain("Now streaming");
	deliverStatus({ stream_lifecycle: "reconfiguring" });
	socket().deliver({
		"config-change": { attemptId: "picture", phase: "applying" },
	});
	await settle();
	expect(getByTestId(container, "config-change-applying")).toBeTruthy();
	deliverStatus({ stream_lifecycle: "reconciling" });
	socket().deliver({
		"config-change": {
			attemptId: "picture",
			phase: "rollback_failed",
			reason: "engine_connection_lost",
		},
	});
	await settle();
	expect(queryByTestId(container, "config-change-applying")).toBeNull();
	expect(header(container)).not.toContain("Streaming");
	expect(header(container)).not.toContain("Not streaming");
	expect(container.textContent).not.toContain("Now streaming");
	expect(container.textContent).not.toContain("Session ended");
	const status = getByTestId(container, "live-stop-status");
	expect(status.textContent).toBe("Stream state not confirmed");
	expect(status.classList.contains("sr-only")).toBe(false);
	expect(controls(container)).toEqual([
		{ label: "Stop Stream", disabled: false },
	]);
	expect(audio()).toBeNull();
	deliverStatus({ stream_lifecycle: "streaming" });
	await settle();
	expect(header(container)).toContain("Streaming");
	expect(container.textContent).toContain("Now streaming");
	expect(container.textContent).not.toContain("Stream state not confirmed");
	expect(audio()?.hasAttribute("disabled")).toBe(false);
	expect(sentCount("streaming.stop")).toBe(0);
});

describe("Live bar Stop confirmation over the real socket", () => {
	it("cannot Stop from a lifecycle-only receipt and confirms once the live boolean arrives", async () => {
		const { container, getByText } = render(LiveView);
		deliverStatus({ stream_lifecycle: "streaming" });
		await settle();
		const idle = getByTestId(container, "idle-cockpit");
		const stop = within(idle).queryByRole("button", { name: "Stop Stream" });
		if (stop) await fireEvent.click(stop);
		expect(sentCount("streaming.stop")).toBe(0);
		expect(stop).toBeNull();
		expect(button(idle, "Start Stream").disabled).toBe(true);

		deliverStatus({ is_streaming: true });
		const dialog = await openLiveStopConfirmation(container);
		expect(sentCount("streaming.stop")).toBe(0);

		await fireEvent.click(getByTestId(dialog, "live-stop-keep"));
		await settle();
		expect(dialog.dataset.state).toBe("closed");
		expect(sentCount("streaming.stop")).toBe(0);

		await endLiveStream(container);
		await settle();
		expect(sentCount("streaming.stop")).toBe(1);
		answer("streaming.stop", { success: true, result: "stopped" });
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		await fireEvent.click(getByTestId(container, "summary-done"));
		expect(getByText("Ready to go live", { selector: "p" })).toBeDefined();
		expect(button(container, "Start Stream").disabled).toBe(false);
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("enables Stop after the connection opens if its live status arrived first", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		dropLink();
		// A native WebSocket opens before any message; this pins the store's
		// defensive ordering if live status is ingested before `connected`.
		await restoreLink(() => {
			deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			expect(
				getByTestId(container, "live-bar-stop").getAttribute("aria-disabled"),
			).toBe("true");
		});
		await settle();
		expect(
			getByTestId(container, "live-bar-stop").getAttribute("aria-disabled"),
		).toBeNull();
		await openLiveStopConfirmation(container);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("uses a fresh live boolean, not the previous idle lifecycle, to offer Stop", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true });
		expect(
			getByTestId(container, "live-bar-stop").getAttribute("aria-disabled"),
		).toBeNull();
		await openLiveStopConfirmation(container);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("enables Stop when only reconnect hydration confirms the stream is still live", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await reconnectAwaitingHydrate();
		const stop = getByTestId(container, "live-bar-stop");
		expect(stop.getAttribute("aria-disabled")).toBe("true");

		answer("streaming.getConfig", {});
		// A remote live reconfiguration can span the reconnect.
		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "reconfiguring",
		});
		await settle();
		expect(stop.getAttribute("aria-disabled")).toBeNull();
		await openLiveStopConfirmation(container);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("enables Stop when only the Start watchdog pull confirms the stream went live", async () => {
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true });
		await settle();
		await elapse(90_000);
		expect(outstanding("status.getStatus")).toHaveLength(1);

		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "reconfiguring",
		});
		await settle();
		expect(
			getByTestId(container, "live-bar-stop").getAttribute("aria-disabled"),
		).toBeNull();
		await openLiveStopConfirmation(container);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it.each([
		"during the outage",
		"after re-authentication without a live boolean",
	] as const)(
		"Stop pressed %s cannot end the stream confirmed by a later hydrate",
		async (when) => {
			const { container } = render(LiveView);
			deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			dropLink();
			await settle();

			async function authenticateReplacement() {
				await restoreLink();
				answer("auth.login", { success: true });
				await settle();
			}

			if (when !== "during the outage") {
				await authenticateReplacement();
				deliverStatus({ stream_lifecycle: "streaming", ssh: true });
			}
			await fireEvent.click(getByTestId(container, "live-bar-stop"));
			const staleDialog = queryByTestId(document.body, "live-stop-confirm");
			const staleEnd = staleDialog && getByTestId(staleDialog, "live-stop-end");

			if (when === "during the outage") await authenticateReplacement();
			answer("streaming.getConfig", {});
			const liveStatus = {
				is_streaming: true,
				stream_lifecycle: "streaming",
			};
			answer("status.getStatus", liveStatus);
			await settle();
			if (when !== "during the outage") {
				// The lifecycle push superseded the first read's stream facts.
				answer("status.getStatus", liveStatus);
				await settle();
			}
			// Try the stale action if the opener incorrectly made one available.
			staleEnd?.click();
			await settle();

			expect(sentCount("streaming.stop")).toBe(0);
			expect(staleDialog).toBeNull();
			expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
			await endLiveStream(container);
			await settle();
			expect(sentCount("streaming.stop")).toBe(1);
			answer("streaming.stop", { success: true, result: "stopped" });
			await settle();
		},
	);

	it("a lifecycle-only external stopping frame disarms a queued End before idle", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const dialog = await openLiveStopConfirmation(container);
		const end = getByTestId(dialog, "live-stop-end");

		socket().deliver({ status: { stream_lifecycle: "stopping" } });
		end.click();
		flushSync();

		expect(getStatus()?.is_streaming).toBe(true);
		expect(getStatus()?.stream_lifecycle).toBe("stopping");
		expect(sentCount("streaming.stop")).toBe(0);
		expect(dialog.dataset.state).toBe("closed");
	});

	it("a non-live lifecycle cannot be lost when the next live frame beats render", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const dialog = await openLiveStopConfirmation(container);
		const end = getByTestId(dialog, "live-stop-end");

		socket().deliver({ status: { stream_lifecycle: "reconciling" } });
		socket().deliver({ status: { stream_lifecycle: "streaming" } });
		end.click();
		flushSync();

		expect(sentCount("streaming.stop")).toBe(0);
		expect(dialog.dataset.state).toBe("closed");
	});

	it("the live layout apply frames do not close an open Stop confirmation", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const dialog = await openLiveStopConfirmation(container);
		expect(sentCount("streaming.stop")).toBe(0);

		// The last placement in the hosted trace reached the page after Stop opened.
		socket().deliver({
			status: { stream_lifecycle: "reconfiguring" },
			seq: 21,
		});
		socket().deliver({ status: { stream_lifecycle: "streaming" }, seq: 22 });
		await settle();
		expect(dialog.dataset.state).toBe("open");
		expect(sentCount("streaming.stop")).toBe(0);

		await fireEvent.click(getByTestId(dialog, "live-stop-end"));
		await settle();
		expect(dialog.dataset.state).toBe("closed");
		expect(sentCount("streaming.stop")).toBe(1);
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
	});

	it.each([
		["settles before End", ["reconfiguring", "streaming"]],
		["is still running at End", ["reconfiguring"]],
	])(
		"a live setting change that %s keeps the open question, and End sends one Stop",
		async (_, lifecycles) => {
			const { container } = render(LiveView);
			deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			const dialog = await openLiveStopConfirmation(container);
			const keep = getByTestId(dialog, "live-stop-keep");

			for (const stream_lifecycle of lifecycles) {
				deliverStatus({ stream_lifecycle });
				await settle();
			}

			expect(dialog.dataset.state).toBe("open");
			expect(document.activeElement).toBe(keep);
			expect(sentCount("streaming.stop")).toBe(0);
			await fireEvent.click(getByTestId(dialog, "live-stop-end"));
			await settle();
			expect(sentCount("streaming.stop")).toBe(1);
			answer("streaming.stop", { success: true, result: "stopped" });
			await settle();
		},
	);

	it.each([
		{ host: false, replaced: true },
		{ host: true, replaced: true },
		{ host: true, replaced: false },
	])(
		"waits for layout before dispatching End and never sends it against a replacement (toast host=$host, replaced=$replaced)",
		async ({ host, replaced }) => {
			vi.stubGlobal("stopStreamingWithNotificationClear", undefined);
			try {
				if (host) render(LayoutToastHost);
				const { container, unmount } = render(LiveView);
				deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
				const dialog = await openLiveStopConfirmation(container);
				const write = sendCompositionWrite(
					{ composition_patch: { alpha: 0.5 } },
					() => true,
				);
				expect(
					outstanding("streaming.setConfig").map(({ input }) => input),
				).toEqual([{ apply_now: true, composition_patch: { alpha: 0.5 } }]);
				deliverStatus({ stream_lifecycle: "reconfiguring" });
				await fireEvent.click(getByTestId(dialog, "live-stop-end"));
				await settle();
				expect(sentCount("streaming.stop")).toBe(0);
				expect(getStreamingOptimismState()).toBe("stopping");
				unmount();

				if (replaced) {
					deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
					deliverStatus({ stream_lifecycle: "starting" });
					deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
				}
				answer("streaming.setConfig", { success: true });
				await expect(write).resolves.toBeUndefined();
				await settle();
				if (outstanding("streaming.stop").length)
					answer("streaming.stop", { success: true, result: "stopped" });
				expect(sentCount("streaming.stop")).toBe(replaced ? 0 : 1);
				if (replaced) {
					expect(getStreamingOptimismState()).toBe("idle");
					await elapse(15_000);
					expect(sentCount("status.getStatus")).toBe(0);
				}
			} finally {
				vi.unstubAllGlobals();
			}
		},
	);

	const CHANGING = { stream_lifecycle: "reconfiguring" };
	it.each([
		...["idle", "starting", "stopping", "stop_failed", "reconciling"].map(
			(stream_lifecycle) =>
				[
					`reports ${stream_lifecycle}`,
					[CHANGING, { stream_lifecycle }, CHANGING],
				] as const,
		),
		[
			"is replaced while live again",
			[CHANGING, { is_streaming: false }, { is_streaming: true, ...CHANGING }],
		] as const,
	])(
		"a live setting change whose stream %s closes the question unsent",
		async (_, frames) => {
			const { container } = render(LiveView);
			deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			const dialog = await openLiveStopConfirmation(container);
			const end = getByTestId(dialog, "live-stop-end");

			// Every frame reaches the store before the queued press and any render.
			for (const status of frames) socket().deliver({ status });
			end.click();
			await settle();

			expect(sentCount("streaming.stop")).toBe(0);
			expect(dialog.dataset.state).toBe("closed");
		},
	);
	it("two delivered End clicks send one Stop RPC without waiting for a reply", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const dialog = await openLiveStopConfirmation(container);
		const end = getByTestId(dialog, "live-stop-end");
		expect(sentCount("streaming.stop")).toBe(0);

		end.click();
		end.click();
		await settle();

		expect(sentCount("streaming.stop")).toBe(1);
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
	});

	it.each([
		{ composition_patch: { layout: "pbp-left-right" } } as const,
		{ composition_patch: { alpha: 0.5 } },
		{ composition_patch: { secondary_input_id: "/dev/video1" } },
		{ composition_rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 } },
	])(
		"End waits for a held composition edit (%j) and its queued save-only edit",
		async (input) => {
			const { container } = render(LiveView);
			deliverStatus({
				is_streaming: true,
				stream_lifecycle: "streaming",
				stop_authority: true,
			});
			const dialog = await openLiveStopConfirmation(container);
			const held = sendCompositionWrite(input, () => true);
			const next = { composition_patch: { alpha: 0.3 } };
			const queued = sendCompositionWrite(next, () => true);
			expect(
				outstanding("streaming.setConfig").map(({ input }) => input),
			).toEqual([{ ...input, apply_now: true }]);

			await fireEvent.click(getByTestId(dialog, "live-stop-end"));
			await settle();
			expect(sentCount("streaming.stop")).toBe(0);
			expect(sentCount("streaming.setConfig")).toBe(1);
			answer("streaming.setConfig", {
				success: true,
				applied: {},
				configChange: { result: "applied", attemptId: "held-edit" },
			});
			await expect(held).resolves.toBeUndefined();
			await settle();
			expect(
				outstanding("streaming.setConfig").map(({ input }) => input),
			).toEqual([next]);
			expect(sentCount("streaming.stop")).toBe(0);
			const saved = { success: true, applied: {} };
			answer("streaming.setConfig", saved);
			await expect(queued).resolves.toEqual(saved);
			expect(sentCount("streaming.stop")).toBe(1);
			answer("streaming.stop", { success: true, result: "stopped" });
			deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
			await settle();
			expect(getStreamingOptimismState()).toBe("idle");
		},
	);

	it("sends Stop at the real RPC timeout when an in-flight layout never answers", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const dialog = await openLiveStopConfirmation(container);
		const write = sendCompositionWrite(
			{ composition_patch: { alpha: 0.5 } },
			() => true,
		);
		expect(outstanding("streaming.setConfig")).toHaveLength(1);
		await fireEvent.click(getByTestId(dialog, "live-stop-end"));
		await settle();
		await elapse(RPC_CALL_TIMEOUT_MS - 1);
		expect(sentCount("streaming.stop")).toBe(0);
		await elapse(1);
		await expect(write).resolves.toBeUndefined();
		expect(sentCount("streaming.stop")).toBe(1);
		answer("streaming.stop", { success: true, result: "stopped" });
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
	});

	it.each([
		{ outcome: "busy", notice: "Couldn't save that change. Please try again." },
		{
			outcome: "stale",
			notice: "Couldn't save that change. Please try again.",
		},
		{ outcome: "saved", notice: undefined },
		{
			outcome: "timeout",
			notice:
				"The device did not confirm whether it saved this change. The settings shown are the last ones it reported.",
		},
	])(
		"reports a queued layout save's $outcome without retrying after Stop",
		async ({ outcome, notice }) => {
			vi.mocked(toast.error).mockClear();
			const { container } = render(LiveView);
			deliverStatus({
				is_streaming: true,
				stream_lifecycle: "streaming",
				stop_authority: true,
			});
			const dialog = await openLiveStopConfirmation(container);
			const first = { x: 0.1, y: 0.1, width: 0.4, height: 0.4 };
			const last = { ...first, x: 0.2 };
			const versioned = outcome === "stale" || outcome === "saved";
			if (versioned) {
				socket().deliver({
					config: {
						composition_revision: "original-layout",
						composition: {
							layout: "pip-top-right",
							secondary_input_id: "camera-b",
						},
					},
				});
				await settle();
			}
			const held = sendCompositionWrite(
				{ composition_rect: first },
				() => true,
			);
			void sendCompositionWrite({ composition_rect: last }, () => true);
			const staged = outstanding("streaming.setConfig")[0];
			const firstWrite = versioned
				? { expected: "original-layout", next: expect.any(String) }
				: undefined;
			expect(staged?.input).toEqual({
				composition_rect: first,
				apply_now: true,
			});
			expect(staged?.composition_write).toEqual(firstWrite);

			await fireEvent.click(getByTestId(dialog, "live-stop-end"));
			await settle();
			await elapse(RPC_CALL_TIMEOUT_MS - 1);
			if (outcome === "stale") {
				socket().deliver({
					config: {
						composition_revision: "another-tab-layout",
						composition: {
							layout: "pip-bottom-left",
							secondary_input_id: "camera-b",
						},
					},
				});
				await settle();
			}
			expect(sentCount("streaming.stop")).toBe(0);
			expect(sentCount("streaming.setConfig")).toBe(1);
			const beforeDeadline = socket().sent.length;
			await elapse(1);
			await expect(held).resolves.toBeUndefined();
			expect(
				socket()
					.sent.slice(beforeDeadline)
					.map(({ path }) => path)
					.filter(
						(path) =>
							path === "streaming.stop" || path === "streaming.setConfig",
					),
			).toEqual(["streaming.stop", "streaming.setConfig"]);
			expect(sentCount("streaming.stop")).toBe(1);
			const firstId = streamingSetConfigInputSchema.parse({
				composition_write: staged?.composition_write,
			}).composition_write?.next;
			const queued = outstanding("streaming.setConfig");
			expect(queued.map(({ input }) => input)).toEqual([
				{ composition_rect: last },
			]);
			expect(queued[0]?.composition_write).toEqual(
				versioned
					? {
							expected: "original-layout",
							after: firstId,
							next: expect.any(String),
						}
					: undefined,
			);
			// The device still owns A's stage even though the client forgot A's reply.
			if (outcome === "busy") {
				answer("streaming.setConfig", {
					success: false,
					applied: {},
					configChange: { result: "busy" },
				});
			} else if (outcome === "stale") {
				answer("streaming.setConfig", {
					success: false,
					applied: {},
					error: "composition_stale",
				});
			} else if (outcome === "saved") {
				answer("streaming.setConfig", {
					success: true,
					applied: {
						composition: {
							layout: "custom",
							secondary_input_id: "camera-b",
							rect: last,
						},
					},
				});
			}
			await settle();
			answer("streaming.stop", { success: true, result: "stopped" });
			deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
			await settle();
			await fireEvent.click(getByTestId(container, "summary-done"));
			await fireEvent.click(button(container, "Start Stream"));
			await settle();
			expect(sentCount("streaming.start")).toBe(outcome === "timeout" ? 0 : 1);
			if (outcome === "timeout") {
				expect(toast.error).not.toHaveBeenCalled();
			}

			// A's late reply must neither settle B nor cause it to be sent again.
			socket().deliver({
				id: staged?.id,
				result: {
					success: true,
					configChange: { result: "applied", attemptId: "first" },
				},
			});
			await elapse(1_000);
			if (outcome === "timeout") {
				expect(sentCount("streaming.start")).toBe(0);
				expect(toast.error).not.toHaveBeenCalled();
				await elapse(RPC_CALL_TIMEOUT_MS - 1_000);
			}
			expect(sentCount("streaming.setConfig")).toBe(2);
			expect(outstanding("streaming.setConfig")).toEqual([]);
			if (notice === undefined) expect(toast.error).not.toHaveBeenCalled();
			else
				expect(toast.error).toHaveBeenCalledExactlyOnceWith("Layout", {
					description: notice,
				});
			expect(sentCount("streaming.stop")).toBe(1);
			expect(sentCount("streaming.start")).toBe(1);
			answer("streaming.start", { success: true });
			await settle();
		},
	);

	it("an external idle commit disarms End and returns focus to main content", async () => {
		const main = document.createElement("main");
		main.id = "main-content";
		main.tabIndex = -1;
		document.body.append(main);
		const { container } = render(LiveView, {}, { baseElement: main });
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const dialog = await openLiveStopConfirmation(container);
		const end = getByTestId(dialog, "live-stop-end");
		expect(document.activeElement).toBe(getByTestId(dialog, "live-stop-keep"));

		// The status reaches the store before the queued activation, but
		// Svelte hasn't had a chance to remove the dialog's DOM yet.
		socket().deliver({
			status: { is_streaming: false, stream_lifecycle: "idle" },
		});
		end.click();
		await settle();

		expect(sentCount("streaming.stop")).toBe(0);
		expect(queryByTestId(container, "live-bar-stop")).toBeNull();
		expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
		expect(document.activeElement).toBe(main);
	});

	it("a live replacement cannot inherit the previous stream's confirmation", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const dialog = await openLiveStopConfirmation(container);
		const end = getByTestId(dialog, "live-stop-end");

		// Both commits arrive before a render; the last live boolean is unchanged.
		socket().deliver({
			status: { is_streaming: false, stream_lifecycle: "idle" },
		});
		socket().deliver({
			status: { is_streaming: true, stream_lifecycle: "streaming" },
		});
		end.click();
		await settle();

		expect(sentCount("streaming.stop")).toBe(0);
		// Bits UI checks for exit animations at the next rendering frame.
		vi.advanceTimersToNextFrame();
		await settle();
		expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
		await endLiveStream(container);
		await settle();
		expect(sentCount("streaming.stop")).toBe(1);
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
	});
});

describe("the running audio label during sign-in hydration", () => {
	const audioLine = (container: HTMLElement) =>
		container
			.querySelector('[data-testid="live-cockpit"] [data-live-value="audio"]')
			?.textContent?.trim();

	it.each([
		["audible replacement", false],
		["adopted replacement", undefined],
	] as const)(
		"does not borrow the silent predecessor's audio fact for an %s",
		async (_, audioOff) => {
			device.usePushedConfig = true;
			socket().deliver({ config: { pipeline: "hdmi", asrc: "USB audio" } });
			const { container } = render(LiveView);
			deliverStatus({
				is_streaming: true,
				stream_lifecycle: "streaming",
				audio_off_active: true,
			});
			await settle();
			expect(audioLine(container)).toBe("No audio");
			dropLink();
			await restoreLink();
			expect(getStatus()?.audio_off_active).toBeUndefined();
			answer("auth.login", { success: true });
			// The early push can arrive before the auth continuation starts the pulls.
			deliverStatus({
				is_streaming: true,
				stream_lifecycle: "streaming",
				...(audioOff === undefined ? {} : { audio_off_active: audioOff }),
			});
			await settle();
			answer("streaming.getConfig", { pipeline: "hdmi", asrc: "USB audio" });
			reject("status.getStatus", "INTERNAL_ERROR");
			await settle();

			expect(audioLine(container)).toBe("USB audio");
			expect(getStatus()?.audio_off_active).toBe(audioOff);
		},
	);

	it("shows known silence on the first authenticated status even when inventory hydration never follows", async () => {
		device.usePushedConfig = true;
		const { container } = render(LiveView);

		deliverStatus({
			is_streaming: true,
			stream_lifecycle: "streaming",
			audio_off_active: true,
		});
		await settle();
		expect(audioLine(container)).toBe("No audio");

		deliverStatus({ is_streaming: true, audio_mix_active: false });
		await settle();
		expect(audioLine(container)).toBe("No audio");
	});

	it("withdraws the old audio mode on a new full engine sample with no mode", () => {
		deliverStatus({
			is_streaming: true,
			audio_mix_active: false,
			active_encode: null,
			audio_off_active: true,
		});
		expect(getStatus()?.audio_off_active).toBe(true);

		deliverStatus({
			is_streaming: true,
			audio_mix_active: false,
			active_encode: null,
		});
		expect(getStatus()?.audio_off_active).toBeUndefined();
	});

	it("keeps the newer audio push across a superseded status pull, but not an admissible full snapshot", async () => {
		device.usePushedConfig = true;
		socket().deliver({ config: { pipeline: "hdmi", asrc: "USB audio" } });
		const { container } = render(LiveView);
		const pulling = pullStatusEvidence();
		deliverStatus({
			is_streaming: true,
			stream_lifecycle: "streaming",
			audio_off_active: true,
		});

		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "streaming",
			audio_off_active: false,
		});
		await settle();
		expect(audioLine(container)).toBe("No audio");

		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "streaming",
		});
		const current = await pulling;
		if (current === undefined)
			throw new Error("expected the fresh status reply");
		ingestPulledStatus(current.status, current.receipt);
		await settle();
		expect(audioLine(container)).toBe("USB audio");
		expect(getStatus()?.audio_off_active).toBeUndefined();
	});
});

describe.each(["stop_failed", "reconciling"] as const)(
	"Live bar Stop while the device reports streaming and %s",
	(stream_lifecycle) => {
		const unconfirmed = { is_streaming: true, stream_lifecycle };
		const live = { is_streaming: true, stream_lifecycle: "streaming" };

		async function expectInertStop(container: HTMLElement): Promise<void> {
			const stop = getByTestId(container, "live-bar-stop");
			expect(stop.getAttribute("aria-disabled")).toBe("true");
			await fireEvent.click(stop);
			expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
			expect(sentCount("streaming.stop")).toBe(0);
		}

		async function expectUsableStop(container: HTMLElement): Promise<void> {
			const stop = getByTestId(container, "live-bar-stop");
			expect(stop.getAttribute("aria-disabled")).toBeNull();
			expect(controls(container)).toEqual([
				{ label: "Stop Stream", disabled: false },
			]);
			expect(band(container)).toBeNull();
			const dialog = await openLiveStopConfirmation(container);
			await fireEvent.click(getByTestId(dialog, "live-stop-keep"));
			await settle();
			expect(dialog.dataset.state).toBe("closed");
			expect(sentCount("streaming.stop")).toBe(0);
			await endLiveStream(container);
			await settle();
			expect(sentCount("streaming.stop")).toBe(1);
			answer("streaming.stop", { success: true, result: "stopped" });
			await settle();
		}

		it.each([
			["in one frame", () => deliverStatus(unconfirmed)],
			[
				"after the live flag",
				() => {
					deliverStatus(live);
					deliverStatus({ stream_lifecycle });
				},
			],
			[
				"before the live flag",
				() => {
					deliverStatus({ stream_lifecycle });
					deliverStatus({ is_streaming: true });
				},
			],
			[
				"in the read after a reconnect",
				async () => {
					deliverStatus(live);
					await reconnectAwaitingHydrate();
					answer("streaming.getConfig", {});
					answer("status.getStatus", unconfirmed);
					await settle();
				},
			],
			[
				"in the push after a reconnect",
				async () => {
					deliverStatus(live);
					await reconnectAwaitingHydrate();
					deliverStatus(unconfirmed);
				},
			],
		] as const)(
			"asks and sends one Stop when it arrives %s",
			async (_, arrive) => {
				const { container } = render(LiveView);
				await arrive();
				await expectUsableStop(container);
			},
		);

		it.each([
			[
				"during the outage",
				async () => {
					dropLink();
					await settle();
				},
			],
			[
				"when only the state reached the new connection",
				async () => {
					await reconnectAwaitingHydrate();
					deliverStatus({ stream_lifecycle });
				},
			],
		] as const)("withholds Stop %s", async (_, act) => {
			const { container } = render(LiveView);
			deliverStatus(unconfirmed);
			await act();
			await expectInertStop(container);
		});

		it("withholds Stop when the current link sends a non-boolean live flag", async () => {
			const { container } = render(LiveView);
			deliverStatus({ is_streaming: "true", stream_lifecycle });
			await expectInertStop(container);
		});

		it("closes a question opened while streaming, then asks again", async () => {
			const { container } = render(LiveView);
			deliverStatus(live);
			const dialog = await openLiveStopConfirmation(container);
			const end = getByTestId(dialog, "live-stop-end");

			socket().deliver({ status: { stream_lifecycle } });
			end.click();
			await settle();

			expect(sentCount("streaming.stop")).toBe(0);
			vi.advanceTimersToNextFrame();
			await settle();
			expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
			expect(document.activeElement).toBe(
				getByTestId(container, "live-bar-stop"),
			);
			await expectUsableStop(container);
		});

		it.each([
			["the link drops", () => dropLink()],
			[
				"another client's Stop begins",
				() => socket().deliver({ status: { stream_lifecycle: "stopping" } }),
			],
			[
				"another client's Stop is refused too",
				() => {
					socket().deliver({ status: { stream_lifecycle: "stopping" } });
					socket().deliver({ status: { stream_lifecycle } });
				},
			],
			[
				"another client stops the stream",
				() =>
					socket().deliver({
						status: { is_streaming: false, stream_lifecycle: "idle" },
					}),
			],
			[
				"another client replaces the stream",
				() => {
					socket().deliver({ status: { stream_lifecycle: "idle" } });
					socket().deliver({ status: { is_streaming: false } });
					socket().deliver({ status: { stream_lifecycle: "starting" } });
					socket().deliver({ status: live });
				},
			],
			[
				"the live flag clears and returns",
				() => {
					socket().deliver({ status: { is_streaming: false } });
					socket().deliver({ status: { is_streaming: true } });
				},
			],
		] as const)("an open question sends nothing once %s", async (_, change) => {
			const { container } = render(LiveView);
			deliverStatus(unconfirmed);
			const dialog = await openLiveStopConfirmation(container);
			const end = getByTestId(dialog, "live-stop-end");

			// The device's word reaches the store before the queued activation.
			change();
			end.click();
			await settle();

			expect(sentCount("streaming.stop")).toBe(0);
			vi.advanceTimersToNextFrame();
			await settle();
			expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
		});

		it.each([
			["live flag", { is_streaming: true, active_encode: null }],
			["lifecycle", { stream_lifecycle }],
			["full status", unconfirmed],
		])(
			"the device's repeated live report keeps the question open (%s)",
			async (_, report) => {
				const { container } = render(LiveView);
				deliverStatus(unconfirmed);
				const dialog = await openLiveStopConfirmation(container);
				deliverStatus(report);
				expect(dialog.dataset.state).toBe("open");
				await fireEvent.click(getByTestId(dialog, "live-stop-end"));
				await settle();
				expect(sentCount("streaming.stop")).toBe(1);
				answer("streaming.stop", { success: true, result: "stopped" });
				await settle();
			},
		);

		it("signing out drops an open question and signing in does not restore it", async () => {
			const first = render(LiveView);
			deliverStatus(unconfirmed);
			const dialog = await openLiveStopConfirmation(first.container);
			const end = getByTestId(dialog, "live-stop-end");

			// Layout replaces the page with sign-in.
			session.authenticated = false;
			first.unmount();
			end.click();
			await settle();
			expect(sentCount("streaming.stop")).toBe(0);

			session.authenticated = true;
			const { container } = render(LiveView);
			await settle();
			expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
			await expectUsableStop(container);
		});

		it("two presses on Stop ask once and two on End send one Stop", async () => {
			const { container } = render(LiveView);
			deliverStatus(unconfirmed);
			const stop = getByTestId(container, "live-bar-stop");
			await fireEvent.click(stop);
			await fireEvent.click(stop);
			const dialog = getByTestId(document.body, "live-stop-confirm");
			expect(sentCount("streaming.stop")).toBe(0);

			const end = getByTestId(dialog, "live-stop-end");
			end.click();
			end.click();
			await settle();
			expect(sentCount("streaming.stop")).toBe(1);
			answer("streaming.stop", { success: true, result: "stopped" });
			await settle();
		});

		it("a late answer sends nothing more", async () => {
			const { container } = render(LiveView);
			deliverStatus(unconfirmed);
			await endLiveStream(container);
			await settle();
			expect(controls(container)).toEqual([
				{ label: "Stopping...", disabled: true },
			]);
			await elapse(14_000);
			await fireEvent.click(getByTestId(container, "live-bar-stop"));
			expect(sentCount("streaming.stop")).toBe(1);

			deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
			await settle();
			answer("streaming.stop", { success: true, result: "stopped" });
			await settle();
			expect(queryByTestId(container, "live-bar-stop")).toBeNull();
			expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();
			expect(sentCount("streaming.stop")).toBe(1);
		});

		it("a Stop refused again is sent once, keeps the stream shown and offers Retry", async () => {
			const { container } = render(LiveView);
			deliverStatus(unconfirmed);
			await endLiveStream(container);
			await settle();
			deliverStatus({ stream_lifecycle });
			answer("streaming.stop", STOP_FAILED_REPLY);
			await settle();
			expect(controls(container)).toEqual([
				{ label: "Stopping...", disabled: true },
			]);
			expect(sentCount("streaming.stop")).toBe(1);

			await elapse(15_000);
			answer("status.getStatus", unconfirmed);
			await settle();
			expect(getByTestId(container, "live-cockpit")).toBeDefined();
			expect(button(container, "Retry").disabled).toBe(false);
			expect(sentCount("streaming.stop")).toBe(1);
		});

		it.each([false, true])(
			"the first watchdog read after refusal retains Retry without a resend (recovered before Retry=%s)",
			async (recovered) => {
				const { container } = render(LiveView);
				deliverStatus(unconfirmed);
				await endLiveStream(container);
				await settle();
				answer("streaming.stop", STOP_FAILED_REPLY);
				await settle();
				expect(sentCount("streaming.stop")).toBe(1);

				await elapse(15_000);
				answer("status.getStatus", unconfirmed);
				await settle();
				expect(queryByTestId(container, "stop-stuck-banner")).not.toBeNull();
				expect(button(container, "Retry").disabled).toBe(false);
				expect(sentCount("streaming.stop")).toBe(1);

				await elapse(2_000);
				answer("status.getStatus", unconfirmed);
				await settle();
				expect(sentCount("streaming.stop")).toBe(1);
				const retry = button(container, "Retry");
				if (recovered) deliverStatus(live);
				retry.click();
				retry.click();
				await settle();
				expect(sentCount("status.getStatus")).toBe(3);
				answer("status.getStatus", recovered ? live : unconfirmed);
				await settle();
				expect(sentCount("streaming.stop")).toBe(2);

				answer("streaming.stop", { success: true, result: "stopped" });
				await elapse(2_000);
				answer("status.getStatus", {
					is_streaming: false,
					stream_lifecycle: "idle",
				});
				await settle();
				expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();
				expect(sentCount("streaming.stop")).toBe(2);
			},
		);
	},
);

describe("a device that settles its own Stop", () => {
	it.each([false, true])(
		"the watchdog never resends onto a stream the device adopted (lifecycle authority=%s)",
		async (authority) => {
			const { container } = render(LiveView);
			const live = {
				is_streaming: true,
				stream_lifecycle: "streaming",
				...(authority ? { stop_authority: true } : {}),
			};
			deliverStatus(live);
			await endLiveStream(container);
			await settle();
			expect(sentCount("streaming.stop")).toBe(1);
			// The target ended, another stream went live, and the device adopted it.
			// The adoption's pushes are lost: only the watchdog's own read sees it.
			answer("streaming.stop", {
				success: false,
				result: "stop_failed",
				reason: "another_stream_live",
			});
			await settle();

			await elapse(15_000);
			answer("status.getStatus", live);
			await settle();
			await elapse(2_000);
			answer("status.getStatus", live);
			await settle();
			// Legacy keeps today's one automatic resend; a device that settles its own
			// Stop is only observed.
			expect(sentCount("streaming.stop")).toBe(authority ? 1 : 2);
			expect(queryByTestId(container, "stop-stuck-banner")).not.toBeNull();
			if (!authority) return;

			// A new press may still target the adopted stream.
			button(container, "Retry").click();
			await settle();
			answer("status.getStatus", live);
			await settle();
			expect(sentCount("streaming.stop")).toBe(2);
		},
	);

	it("stays observation-only for the whole Stop, even after a rollback reports no authority", async () => {
		const { container } = render(LiveView);
		deliverStatus({
			is_streaming: true,
			stream_lifecycle: "streaming",
			stop_authority: true,
		});
		await endLiveStream(container);
		await settle();
		answer("streaming.stop", {
			success: false,
			result: "stop_failed",
			reason: "authority_lost",
		});
		await settle();
		// The replacement engine is live and does not settle its own Stop.
		const rolledBack = {
			is_streaming: true,
			stream_lifecycle: "streaming",
			stop_authority: false,
		};
		deliverStatus(rolledBack);
		await elapse(15_000);
		answer("status.getStatus", rolledBack);
		await settle();
		await elapse(2_000);
		answer("status.getStatus", rolledBack);
		await settle();
		expect(sentCount("streaming.stop")).toBe(1);
		expect(queryByTestId(container, "stop-stuck-banner")).not.toBeNull();
	});

	it("a later lifecycle frame without the field clears a stale authority, so a legacy device keeps its resend", async () => {
		const { container } = render(LiveView);
		deliverStatus({
			is_streaming: true,
			stream_lifecycle: "streaming",
			stop_authority: true,
		});
		// The engine was replaced by one without lifecycle authority before the press.
		const live = { is_streaming: true, stream_lifecycle: "streaming" };
		deliverStatus(live);
		await endLiveStream(container);
		await settle();
		answer("streaming.stop", {
			success: false,
			result: "stop_failed",
			reason: "another_stream_live",
		});
		await settle();
		await elapse(15_000);
		answer("status.getStatus", live);
		await settle();
		await elapse(2_000);
		answer("status.getStatus", live);
		await settle();
		expect(sentCount("streaming.stop")).toBe(2);
	});
});

describe("Stop Retry ownership across read and dispatch", () => {
	const live = { is_streaming: true, stream_lifecycle: "reconciling" };
	const idle = { is_streaming: false, stream_lifecycle: "idle" };

	async function showDelay(
		container: HTMLElement,
		{
			status = live,
			leaveStopPending = false,
		}: {
			readonly status?: typeof live;
			readonly leaveStopPending?: boolean;
		} = {},
	): Promise<HTMLButtonElement> {
		deliverStatus(status);
		await endLiveStream(container);
		await settle();
		if (!leaveStopPending) answer("streaming.stop", STOP_FAILED_REPLY);
		await elapse(15_000);
		answer("status.getStatus", status);
		await settle();
		expect(sentCount("streaming.stop")).toBe(1);
		return button(container, "Retry");
	}

	it.each(
		["reconciling", "stop_failed"].flatMap((stream_lifecycle) =>
			["delay", "read", "idle reply", "unknown reply"].map((during) => ({
				status: { is_streaming: true, stream_lifecycle },
				during,
			})),
		),
	)(
		"honors one enabled Retry in $status.stream_lifecycle during automatic confirmation ($during)",
		async ({ status, during }) => {
			const { container } = render(LiveView);
			const retry = await showDelay(container, { status });
			if (during === "read") await elapse(2_000);
			expect(retry.disabled).toBe(false);
			retry.click();
			await settle();
			expect(sentCount("streaming.stop")).toBe(1);

			if (during !== "read") await elapse(2_000);
			expect(sentCount("status.getStatus")).toBe(2);
			answer(
				"status.getStatus",
				during === "idle reply"
					? idle
					: during === "unknown reply"
						? {}
						: status,
			);
			await settle();
			expect(sentCount("streaming.stop")).toBe(
				during === "idle reply" || during === "unknown reply" ? 1 : 2,
			);
			if (during === "idle reply") {
				expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();
			} else if (during === "unknown reply") {
				expect(retry.disabled).toBe(false);
			} else {
				expect(retry.disabled).toBe(true);
				answer("streaming.stop", STOP_FAILED_REPLY);
				await settle();
				expect(retry.disabled).toBe(true);
				await elapse(2_000);
				expect(sentCount("status.getStatus")).toBe(3);
				answer("status.getStatus", {});
				await settle();
				expect(sentCount("streaming.stop")).toBe(2);
				expect(retry.disabled).toBe(false);
			}
		},
	);

	it.each([
		"same owner",
		"idle",
		"stream replacement",
		"link replacement",
	] as const)(
		"deduplicates a Retry waiting behind a composition write (%s)",
		async (outcome) => {
			const { container } = render(LiveView);
			const retry = await showDelay(container);
			await elapse(2_000);
			answer("status.getStatus", live);
			await settle();
			const write = sendCompositionWrite(
				{ composition_patch: { alpha: 0.5 } },
				() => true,
			);
			expect(
				outstanding("streaming.setConfig").map(({ input }) => input),
			).toEqual([{ apply_now: true, composition_patch: { alpha: 0.5 } }]);

			retry.click();
			await settle();
			answer("status.getStatus", live);
			await elapse(2_000);
			answer("status.getStatus", live);
			await settle();
			expect(sentCount("streaming.stop")).toBe(1);
			expect(sentCount("status.getStatus")).toBe(4);
			retry.click();
			await settle();
			// Serve any extra cycle so the final assertion catches its queued Stop.
			if (outstanding("status.getStatus").length !== 0) {
				answer("status.getStatus", live);
				await elapse(2_000);
				answer("status.getStatus", live);
				await settle();
			}

			if (outcome === "link replacement") {
				const dropped = expect(write).rejects.toBeInstanceOf(Error);
				await reconnectAwaitingHydrate();
				await dropped;
				answer("streaming.getConfig", {});
				answer("status.getStatus", live);
			} else {
				if (outcome !== "same owner") deliverStatus(idle);
				if (outcome === "stream replacement") deliverStatus(live);
				answer("streaming.setConfig", { success: true });
				await write;
			}
			await settle();
			expect(sentCount("streaming.stop")).toBe(
				outcome === "same owner" ? 2 : 1,
			);
			expect(sentCount("status.getStatus")).toBe(
				outcome === "link replacement" ? 5 : 4,
			);
			if (outcome === "same owner") {
				expect(retry.disabled).toBe(true);
				answer("streaming.stop", STOP_FAILED_REPLY);
				await settle();
				expect(retry.disabled).toBe(false);
			} else {
				expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();
			}
		},
	);

	it.each([
		{ automatic: true, pending: "stopping", confirmation: {}, stops: 1 },
		{ automatic: true, pending: "reconfiguring", confirmation: {}, stops: 1 },
		{
			automatic: true,
			pending: "stopping",
			confirmation: { is_streaming: true },
			stops: 2,
		},
		{
			automatic: true,
			pending: "reconfiguring",
			confirmation: { is_streaming: true, stream_lifecycle: "reconfiguring" },
			stops: 1,
		},
		{ automatic: false, pending: undefined, confirmation: {}, stops: 1 },
		{ automatic: false, pending: "stopping", confirmation: {}, stops: 1 },
		{ automatic: false, pending: undefined, confirmation: "error", stops: 1 },
		{
			automatic: false,
			pending: undefined,
			confirmation: { stream_lifecycle: "streaming" },
			stops: 1,
		},
	])(
		"uses the newest live evidence before dispatch (automatic=$automatic, phase=$pending, reply=$confirmation)",
		async ({ automatic, pending, confirmation, stops }) => {
			const { container } = render(LiveView);
			const status = automatic
				? { is_streaming: true, stream_lifecycle: "streaming" }
				: live;
			if (automatic) {
				deliverStatus(status);
				await endLiveStream(container);
				await settle();
				answer("streaming.stop", STOP_FAILED_REPLY);
				await settle();
			} else {
				await showDelay(container);
				await elapse(2_000);
				answer("status.getStatus", live);
				await settle();
			}

			const write = sendCompositionWrite(
				{ composition_patch: { alpha: 0.5 } },
				() => true,
			);
			expect(
				outstanding("streaming.setConfig").map(({ input }) => input),
			).toEqual([{ apply_now: true, composition_patch: { alpha: 0.5 } }]);
			if (automatic) await elapse(15_000);
			else button(container, "Retry").click();
			answer("status.getStatus", status);
			await settle();
			const retry = button(container, "Retry");
			expect(retry.disabled).toBe(true);
			expect(sentCount("streaming.stop")).toBe(1);

			if (pending !== undefined) deliverStatus({ stream_lifecycle: pending });
			await elapse(2_000);
			if (confirmation === "error")
				reject("status.getStatus", "INTERNAL_ERROR");
			else answer("status.getStatus", confirmation);
			await settle();
			expect(sentCount("status.getStatus")).toBe(automatic ? 2 : 4);
			expect(sentCount("streaming.stop")).toBe(1);
			answer("streaming.setConfig", { success: true });
			await write;
			await settle();
			expect(sentCount("streaming.stop")).toBe(stops);

			if (stops === 1) {
				expect(retry.disabled).toBe(false);
				retry.click();
				await settle();
				answer("status.getStatus", { is_streaming: true });
				await settle();
				expect(sentCount("streaming.stop")).toBe(2);
				expect(sentCount("status.getStatus")).toBe(automatic ? 3 : 5);
			}
			answer("streaming.stop", { success: true, result: "stopped" });
			deliverStatus(idle);
			await settle();
		},
	);

	it.each([
		"direct and idle reply",
		"held dispatch and idle reply",
		"canceled before dispatch",
		"replaced after dispatch",
	] as const)(
		"checks joined Retry settlement only after an actual current send (%s)",
		async (outcome) => {
			const { container } = render(LiveView);
			const retry = await showDelay(container);
			const held = outcome === "held dispatch and idle reply";
			const canceled = outcome === "canceled before dispatch";
			const replaced = outcome === "replaced after dispatch";
			const write =
				held || canceled
					? sendCompositionWrite(
							{ composition_patch: { alpha: 0.5 } },
							() => true,
						)
					: undefined;
			retry.click();
			await elapse(2_000);
			answer("status.getStatus", live);
			await settle();
			expect(sentCount("status.getStatus")).toBe(2);
			expect(sentCount("streaming.stop")).toBe(write === undefined ? 2 : 1);
			if (write !== undefined) {
				await elapse(2_000);
				expect(sentCount("status.getStatus")).toBe(2);
				if (canceled) deliverStatus(idle);
				answer("streaming.setConfig", { success: true });
				await write;
				await settle();
			}

			expect(sentCount("streaming.stop")).toBe(canceled ? 1 : 2);
			expect(sentCount("status.getStatus")).toBe(2);
			if (!canceled && !held)
				answer("streaming.stop", { success: true, result: "stopped" });
			if (replaced) {
				deliverStatus(idle);
				deliverStatus(live);
			}
			await elapse(2_000);
			const checked = !canceled && !replaced;
			expect(sentCount("status.getStatus")).toBe(checked ? 3 : 2);
			if (held) {
				expect(outstanding("streaming.stop").map(({ input }) => input)).toEqual(
					[undefined],
				);
				answer("streaming.stop", { success: true, result: "stopped" });
			}
			if (checked) answer("status.getStatus", idle);
			await settle();
			expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();
			expect(getStreamingOptimismState()).toBe("idle");
			await elapse(2_000);
			expect(sentCount("streaming.stop")).toBe(canceled ? 1 : 2);
			expect(sentCount("status.getStatus")).toBe(checked ? 3 : 2);
		},
	);

	it.each(["reconciling", "stop_failed"] as const)(
		"does not repull a superseded joined Retry settlement in %s",
		async (stream_lifecycle) => {
			const { container } = render(LiveView);
			const status = { is_streaming: true, stream_lifecycle };
			deliverStatus({ ssh: false });
			const retry = await showDelay(container, { status });
			retry.click();
			await elapse(2_000);
			answer("status.getStatus", status);
			await settle();
			expect(sentCount("streaming.stop")).toBe(2);
			expect(sentCount("status.getStatus")).toBe(2);
			answer("streaming.stop", { success: true, result: "stopped" });

			await elapse(2_000);
			expect(sentCount("status.getStatus")).toBe(3);
			deliverStatus(status);
			await settle();
			answer("status.getStatus", { ...idle, ssh: true });
			await settle();
			await elapse(2_000);

			expect(sentCount("streaming.stop")).toBe(2);
			expect(sentCount("status.getStatus")).toBe(3);
			expect(getStatus()?.ssh).toBe(true);
			expect(getStatus()?.stream_lifecycle).toBe(stream_lifecycle);
			expect(getStreamingOptimismState()).toBe("stopping");
			expect(getByTestId(container, "live-cockpit")).toBeDefined();
			expect(retry.disabled).toBe(false);
		},
	);

	it("an accepted Retry and late refusal cannot affect the replacement Stop", async () => {
		const { container } = render(LiveView);
		const oldRetry = await showDelay(container, { leaveStopPending: true });
		await elapse(2_000);
		expect(oldRetry.disabled).toBe(false);
		oldRetry.click();
		deliverStatus(idle);
		deliverStatus(live);
		await endLiveStream(container);
		await settle();
		expect(sentCount("streaming.stop")).toBe(2);

		answer("streaming.stop", STOP_FAILED_REPLY, "oldest");
		await elapse(15_000);
		expect(outstanding("status.getStatus")).toHaveLength(2);
		expect(getStreamingOptimismState()).toBe("stopping");
		expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();

		answer("streaming.stop", STOP_FAILED_REPLY);
		answer("status.getStatus", live, "newest");
		await settle();
		const retry = button(container, "Retry");
		expect(retry.disabled).toBe(false);
		retry.click();
		answer("status.getStatus", live, "oldest");
		await settle();
		expect(sentCount("streaming.stop")).toBe(2);

		await elapse(2_000);
		answer("status.getStatus", live);
		await settle();
		expect(sentCount("streaming.stop")).toBe(3);
		expect(sentCount("status.getStatus")).toBe(4);
		answer("streaming.stop", { success: true, result: "stopped" });
		deliverStatus(idle);
		await settle();
		expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();
	});
});

it.each([
	{
		name: "a reconciling echo through direct dispatch",
		host: false,
		before: "reconciling",
		receipt: { stream_lifecycle: "reconciling" },
		stopSends: 1,
	},
	{
		name: "a reconciling snapshot through the toast host",
		host: true,
		before: "reconciling",
		receipt: { is_streaming: true, stream_lifecycle: "reconciling" },
		stopSends: 1,
	},
	{
		name: "entry into reconciliation from stop_failed",
		host: true,
		before: "stop_failed",
		receipt: { stream_lifecycle: "reconciling" },
		stopSends: 0,
	},
	{
		name: "idle before the live flag clears",
		host: false,
		before: "reconciling",
		receipt: { stream_lifecycle: "idle" },
		stopSends: 0,
	},
	{
		name: "a newer Start",
		host: true,
		before: "reconciling",
		receipt: { stream_lifecycle: "starting" },
		stopSends: 0,
	},
])(
	"an End in an uncertain phase waits for composition: $name cannot replay it",
	async ({ host, before, receipt, stopSends }) => {
		vi.stubGlobal("stopStreamingWithNotificationClear", undefined);
		try {
			if (host) render(LayoutToastHost);
			const { container } = render(LiveView);
			deliverStatus({ is_streaming: true, stream_lifecycle: before });
			const dialog = await openLiveStopConfirmation(container);
			const write = sendCompositionWrite(
				{ composition_patch: { alpha: 0.5 } },
				() => true,
			);
			expect(
				outstanding("streaming.setConfig").map(({ input }) => input),
			).toEqual([{ apply_now: true, composition_patch: { alpha: 0.5 } }]);
			await fireEvent.click(getByTestId(dialog, "live-stop-end"));
			await settle();
			expect(sentCount("streaming.stop")).toBe(0);

			deliverStatus(receipt);
			answer("streaming.setConfig", { success: true });
			await expect(write).resolves.toBeUndefined();
			await settle();
			expect(sentCount("streaming.stop")).toBe(stopSends);
			if (stopSends !== 0) {
				answer("streaming.stop", { success: true, result: "stopped" });
				await settle();
			}
		} finally {
			vi.unstubAllGlobals();
		}
	},
);

it("an End held behind layout in reconciliation cannot send on a replacement authority link", async () => {
	const { container } = render(LiveView);
	const live = {
		is_streaming: true,
		stream_lifecycle: "reconciling",
		stop_authority: true,
	};
	deliverStatus(live);
	const write = sendCompositionWrite(
		{ composition_patch: { alpha: 0.5 } },
		() => true,
	);
	await endLiveStream(container);
	await settle();
	expect(sentCount("streaming.stop")).toBe(0);

	await reconnectAwaitingHydrate();
	await expect(write).resolves.toBeUndefined();
	answer("streaming.getConfig", {});
	answer("status.getStatus", live);
	await settle();
	await elapse(15_000);
	expect(sentCount("status.getStatus")).toBeGreaterThanOrEqual(1);
	expect(sentCount("streaming.stop")).toBe(0);

	deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
	deliverStatus(live);
	await endLiveStream(container);
	await settle();
	expect(sentCount("streaming.stop")).toBe(1);
	answer("streaming.stop", { success: true, result: "stopped" });
	await settle();
});

it("a question open while reconciling survives the same stream's recovery", async () => {
	const { container } = render(LiveView);
	deliverStatus({ is_streaming: true, stream_lifecycle: "reconciling" });
	const dialog = await openLiveStopConfirmation(container);
	deliverStatus({ stream_lifecycle: "streaming" });
	expect(dialog.dataset.state).toBe("open");
	await fireEvent.click(getByTestId(dialog, "live-stop-end"));
	await settle();
	expect(sentCount("streaming.stop")).toBe(1);
	answer("streaming.stop", { success: true, result: "stopped" });
	await settle();
});

it("a previous connection's stopping does not withhold Stop from a stream reported live now", async () => {
	const { container } = render(LiveView);
	deliverStatus({ is_streaming: true, stream_lifecycle: "stopping" });
	await reconnectAwaitingHydrate();
	deliverStatus({ is_streaming: true });
	expect(
		getByTestId(container, "live-bar-stop").getAttribute("aria-disabled"),
	).toBeNull();
	await openLiveStopConfirmation(container);
	expect(sentCount("streaming.stop")).toBe(0);
});

it("a device already stopping keeps the Live bar Stop inert", async () => {
	const { container } = render(LiveView);
	deliverStatus({ is_streaming: true, stream_lifecycle: "stopping" });
	const stop = getByTestId(container, "live-bar-stop");
	expect(stop.getAttribute("aria-disabled")).toBe("true");
	await fireEvent.click(stop);
	expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
	expect(sentCount("streaming.stop")).toBe(0);
});

it("does not combine a stopping push after reconnect with the previous link's live flag", async () => {
	const { container } = render(LiveView);
	deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });

	await reconnectAwaitingHydrate();
	deliverStatus({ stream_lifecycle: "stopping" });

	expect(header(container)).not.toContain("Stopping...");
	expect(controls(container)).toEqual([
		{ label: "Stop Stream", disabled: false },
	]);
	const stop = getByTestId(container, "live-bar-stop");
	// Still not authorized to open the dialog on stale live evidence.
	expect(stop.getAttribute("aria-disabled")).toBe("true");
	await fireEvent.click(stop);
	expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
	expect(sentCount("streaming.stop")).toBe(0);

	deliverStatus({ is_streaming: true });
	expect(header(container)).toContain("Stopping...");
	expect(controls(container)).toEqual([
		{ label: "Stopping...", disabled: true },
	]);
	await fireEvent.click(stop);
	expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
	expect(sentCount("streaming.stop")).toBe(0);
});

it.each(["idle", "starting"] as const)(
	"does not carry live Stop evidence through a lifecycle-only %s boundary",
	(boundary) => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		deliverStatus({ stream_lifecycle: boundary });
		deliverStatus({ stream_lifecycle: "stopping" });

		expect(header(container)).not.toContain("Stopping...");
		expect(controls(container)).toEqual([
			{ label: "Stop Stream", disabled: false },
		]);
		deliverStatus({ is_streaming: true });
		expect(header(container)).toContain("Stopping...");
		expect(controls(container)).toEqual([
			{ label: "Stopping...", disabled: true },
		]);
	},
);

it("does not reuse a retired stream's stopping phase for a replacement live flag", async () => {
	const { container } = render(LiveView);
	deliverStatus({ is_streaming: true, stream_lifecycle: "stopping" });
	expect(header(container)).toContain("Stopping...");
	deliverStatus({ is_streaming: false });
	expect(header(container)).not.toContain("Stopping...");

	deliverStatus({ is_streaming: true });
	expect(header(container)).not.toContain("Stopping...");
	expect(controls(container)).toEqual([
		{ label: "Stop Stream", disabled: false },
	]);
	await fireEvent.click(getByTestId(container, "live-bar-stop"));
	expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
	expect(sentCount("streaming.stop")).toBe(0);

	deliverStatus({ stream_lifecycle: "stopping" });
	expect(header(container)).toContain("Stopping...");
	expect(controls(container)).toEqual([
		{ label: "Stopping...", disabled: true },
	]);
});

it.each(["missing", "older", "newer"] as const)(
	"uses only admitted pending Stop facts after two superseded hydrates (false receipt: %s)",
	async (falseReceipt) => {
		const { container } = render(LiveView);
		const pending = { is_streaming: true, stream_lifecycle: "stopping" };
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const read = pullStatusEvidence();
		answer("status.getStatus", pending);
		const oldLink = await read;
		if (oldLink === undefined)
			throw new Error("old-link reply was not buffered");

		await reconnectAwaitingHydrate();
		answer("streaming.getConfig", {});
		if (falseReceipt === "older")
			deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		deliverStatus({ stream_lifecycle: "stopping" });
		ingestPulledStatus(oldLink.status, oldLink.receipt);
		await settle();
		expect(header(container)).not.toContain("Stopping...");

		answer("status.getStatus", pending);
		await settle();
		expect(outstanding("status.getStatus")).toHaveLength(1);
		deliverStatus({ stream_lifecycle: "stopping" });
		if (falseReceipt === "newer") deliverStatus({ is_streaming: false });
		answer("status.getStatus", pending);
		await settle();
		expect(header(container)).not.toContain("Stopping...");
		expect(outstanding("status.getStatus")).toHaveLength(0);
		expect(sentCount("status.getStatus")).toBe(3); // One old link, two new.
		if (falseReceipt === "missing") {
			expect(header(container)).toContain("Streaming");
			const stop = getByTestId(container, "live-bar-stop");
			expect(stop.getAttribute("aria-disabled")).toBe("true");
			await fireEvent.click(stop);
			expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
		} else {
			expect(header(container)).toContain("Not streaming");
		}

		deliverStatus({ is_streaming: true });
		if (falseReceipt === "newer") {
			expect(header(container)).not.toContain("Stopping...");
			expect(controls(container)).toEqual([
				{ label: "Stop Stream", disabled: false },
			]);
			deliverStatus({ stream_lifecycle: "stopping" });
		}
		expect(header(container)).toContain("Stopping...");
		expect(controls(container)).toEqual([
			{ label: "Stopping...", disabled: true },
		]);
		expect(sentCount("streaming.stop")).toBe(0);
	},
);

it.each(["false", "true", 1, null])(
	"does not project or announce pending Stop from malformed live flag %j",
	(is_streaming) => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		deliverStatus({ is_streaming, stream_lifecycle: "stopping" });

		expect(header(container)).not.toContain("Stopping...");
		expect(getByTestId(container, "live-stop-status").textContent).toBe("");
	},
);

it("#775 announces retry only when the reconciling Stop becomes usable", async () => {
	const { container } = render(LiveView);
	const status = { is_streaming: false, stream_lifecycle: "reconciling" };
	deliverStatus(status);
	const announcement = getByTestId(container, "live-stop-status");
	expect(announcement.getAttribute("aria-live")).toBe("polite");
	expect(announcement.textContent).toBe("Stream state not confirmed");
	const stop = getByTestId(container, "unconfirmed-stream-stop");
	expect(controls(container)).toEqual(STOP_AND_START);
	const updates: string[] = [];
	const observer = new MutationObserver(() => {
		updates.push(announcement.textContent ?? "");
	});
	observer.observe(announcement, {
		characterData: true,
		childList: true,
		subtree: true,
	});
	try {
		await stopUnconfirmedStream(container);
		await settle();
		expect(controls(container)).toEqual(STOPPING_AND_START);
		expect(stop.getAttribute("aria-busy")).toBe("true");
		const beforeReply = announcement.textContent;
		answer("streaming.stop", { success: true, result: "stopping" });
		await settle();
		expect(outstanding("streaming.stop")).toEqual([]);
		expect(sentCount("streaming.stop")).toBe(1);
		expect(controls(container)).toEqual(STOPPING_AND_START);
		expect([beforeReply, announcement.textContent]).toEqual([
			"Stopping...",
			"Stopping...",
		]);

		deliverStatus(status);
		await elapse(15_000);
		await settle();
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(controls(container)).toEqual(STOPPING_AND_START);
		expect(updates).toEqual(["Stopping..."]);

		// The first sweep strictly after the pending lifetime releases Retry.
		await elapse(1_000);
		await settle();
		expect(getOperationPhase(KEY)).toBe("timed_out");
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(stop.getAttribute("aria-busy")).toBe("false");
		expect(getByTestId(container, "live-stop-status")).toBe(announcement);
		expect(updates).toEqual(["Stopping...", NOT_CONFIRMED]);
		expect(sentCount("streaming.stop")).toBe(1);

		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		expect(band(container)).toBeNull();
		expect(announcement.textContent).toBe("");
		expect(controls(container)).toEqual(START_ONLY);
		expect(sentCount("streaming.start")).toBe(0);
	} finally {
		observer.disconnect();
	}
});

it("announces pending Stop once in an existing polite region", async () => {
	const { container } = render(LiveView);
	deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
	const announcement = getByTestId(container, "live-stop-status");
	expect(announcement.getAttribute("role")).toBe("status");
	expect(announcement.getAttribute("aria-live")).toBe("polite");
	expect(announcement.textContent).toBe("");
	const updates: string[] = [];
	const observer = new MutationObserver(() => {
		updates.push(announcement.textContent ?? "");
	});
	observer.observe(announcement, {
		characterData: true,
		childList: true,
		subtree: true,
	});
	try {
		deliverStatus({ stream_lifecycle: "stopping" });
		await settle();
		expect(announcement.textContent).toBe("Stopping...");
		const pendingAnnouncements = [
			...container.querySelectorAll(
				'[role="status"], [role="alert"], [role="log"], [aria-live]',
			),
		].filter((region) => region.textContent?.includes("Stopping..."));
		expect(pendingAnnouncements).toEqual([announcement]);
		deliverStatus({ is_streaming: true, stream_lifecycle: "stopping" });
		deliverStatus({ stream_lifecycle: "stopping" });
		await settle();
		expect(getByTestId(container, "live-stop-status")).toBe(announcement);
		expect(updates).toEqual(["Stopping..."]);
		expect(
			within(container).getByRole("heading", { level: 1, name: "Live" }),
		).toBeDefined();
	} finally {
		observer.disconnect();
	}
});

it.each([false, true])(
	"Stop decision table / quarantine status / prior streaming=%s / announce hold and withhold Stop",
	async (is_streaming) => {
		const { container } = render(LiveView);
		const announcement = getByTestId(container, "live-stop-status");
		deliverStatus({
			is_streaming,
			stream_lifecycle: is_streaming ? "streaming" : "reconciling",
		});
		await settle();
		if (!is_streaming)
			expect(announcement.textContent?.trim()).toBe(
				"Stream state not confirmed",
			);
		const previousStop = getByTestId(
			container,
			is_streaming ? "live-bar-stop" : "unconfirmed-stream-stop",
		);
		previousStop.focus();
		expect(document.activeElement).toBe(previousStop);
		deliverStatus({
			is_streaming,
			stream_lifecycle: "stop_failed",
			stop_restart_required: true,
		});
		await settle();
		const notice =
			"Stop not confirmed. You can start another stream when the streaming service is idle.";
		expect(
			getByTestId(container, "stop-restart-required").textContent?.trim(),
		).toBe(notice);
		expect(announcement.textContent?.trim()).toBe(notice);
		expect(document.activeElement).toBe(
			within(container).getByRole("heading", { level: 1, name: "Live" }),
		);
		expect(queryByTestId(container, "stop-stuck-retry")).toBeNull();
		expect(queryByTestId(container, "live-bar-stop")).toBeNull();
		expect(controls(container)).toEqual([]);
		expect(sentCount("streaming.stop")).toBe(0);

		deliverStatus({
			is_streaming: false,
			stream_lifecycle: "idle",
			stop_restart_required: false,
			stop_restart_recovered: true,
		});
		await settle();
		expect(queryByTestId(container, "stop-restart-required")).toBeNull();
		expect(
			getByTestId(container, "stop-not-confirmed").textContent?.trim(),
		).toBe("Stop not confirmed");
		expect(announcement.textContent?.trim()).toBe("Stop not confirmed");
		expect(controls(container)).toEqual([
			{ label: "Start Stream", disabled: false },
		]);
		expect(sentCount("streaming.start")).toBe(0);
	},
);

it("shows the old Stop as unconfirmed on a fresh Live view after restart", async () => {
	deliverStatus({
		is_streaming: false,
		stream_lifecycle: "idle",
		stop_restart_required: false,
		stop_restart_recovered: true,
	});
	const { container } = render(LiveView);
	await settle();
	expect(getByTestId(container, "stop-not-confirmed").textContent?.trim()).toBe(
		"Stop not confirmed",
	);
	expect(controls(container)).toEqual([
		{ label: "Start Stream", disabled: false },
	]);
	expect(sentCount("streaming.start")).toBe(0);
	deliverStatus({
		is_streaming: true,
		stream_lifecycle: "streaming",
		stop_restart_recovered: false,
	});
	await settle();
	expect(queryByTestId(container, "stop-not-confirmed")).toBeNull();
});

it("focuses the heading on entry without focusing the live announcement, then restores Start", async () => {
	deliverStatus({
		is_streaming: false,
		stream_lifecycle: "stop_failed",
		stop_restart_required: true,
	});
	const { container } = render(LiveView);
	await settle();
	expect(document.activeElement).toBe(
		within(container).getByRole("heading", { level: 1, name: "Live" }),
	);
	deliverStatus({
		is_streaming: false,
		stream_lifecycle: "idle",
		stop_restart_required: false,
		stop_restart_recovered: true,
	});
	await settle();
	expect(document.activeElement).toBe(button(container, "Start Stream"));
	expect(sentCount("streaming.start")).toBe(0);
});

it("moves focus off a disappearing idle Retry without resending Stop", async () => {
	const { container } = render(LiveView);
	deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
	await endLiveStream(container);
	await settle();
	answer("streaming.stop", { success: false, result: "stopping" });
	await elapse(15_000);
	answer("status.getStatus", {});
	await settle();
	getByTestId(container, "stop-stuck-retry").focus();
	deliverStatus({
		is_streaming: false,
		stream_lifecycle: "stop_failed",
		stop_restart_required: true,
	});
	await settle();
	expect(document.activeElement).toBe(
		within(container).getByRole("heading", { level: 1, name: "Live" }),
	);
	expect(queryByTestId(container, "stop-stuck-retry")).toBeNull();
	expect(sentCount("streaming.stop")).toBe(1);
});

it("restores pending Stop controls from reconnect hydration without resending Stop", async () => {
	const { container } = render(LiveView);
	const pending = { is_streaming: true, stream_lifecycle: "stopping" };
	deliverStatus(pending);

	await reconnectAwaitingHydrate();
	expect(header(container)).not.toContain("Stopping...");
	expect(controls(container)).toEqual([
		{ label: "Stop Stream", disabled: false },
	]);

	answer("streaming.getConfig", {});
	answer("status.getStatus", pending);
	await settle();

	expect(header(container)).toContain("Stopping...");
	expect(controls(container)).toEqual([
		{ label: "Stopping...", disabled: true },
	]);
	await fireEvent.click(getByTestId(container, "live-bar-stop"));
	expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();
	expect(sentCount("streaming.stop")).toBe(0);

	deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
	expect(header(container)).toContain("Not streaming");
	await fireEvent.click(getByTestId(container, "summary-done"));
	expect(controls(container)).toEqual(START_ONLY);
	expect(sentCount("streaming.stop")).toBe(0);
});

it.each(["Stop button", "main landmark"] as const)(
	"a pending Stop push preserves focus ownership from the %s",
	async (focused) => {
		const main = document.createElement("main");
		main.id = "main-content";
		main.tabIndex = -1;
		document.body.append(main);
		const { container } = render(LiveView, {}, { baseElement: main });
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const stop = button(container, "Stop Stream");
		const heading = within(container).getByRole("heading", { level: 1 });
		const initialFocus = focused === "Stop button" ? stop : main;
		initialFocus.focus();
		expect(document.activeElement).toBe(initialFocus);
		expect(queryByTestId(document.body, "live-stop-confirm")).toBeNull();

		deliverStatus({ stream_lifecycle: "stopping" });
		await settle();

		expect(stop.disabled).toBe(true);
		expect(document.activeElement).toBe(
			focused === "Stop button" ? heading : main,
		);
	},
);

it("updates the live link after a standalone modems frame and records the next sample", () => {
	const roster = (network: string): ModemList => ({
		"31": {
			ifname: "wwan3",
			name: "RM520N - 58201",
			model: "RM520N",
			network_type: { supported: ["5G"], active: "5G" },
			status: {
				network,
				network_type: "5G",
				signal: 58,
				roaming: false,
				connection: "connected",
			},
		},
	});
	const sample = (rtt: number): LinkTelemetryMessage => ({
		links: [
			{
				conn_id: "0",
				link_id: "modem-31",
				iface: "wwan3",
				rtt_ms: rtt,
				nak_count: 0,
				weight_percent: 100,
				stale: false,
			},
		],
	});
	deliverStatus({
		modems: roster("Northwind"),
		is_streaming: true,
		stream_lifecycle: "streaming",
		linkTelemetry: sample(20),
	});
	const { container } = render(LiveView);
	const liveName = () =>
		container.querySelector("[data-link-name]")?.textContent;
	expect(liveName()).toContain("Northwind");
	socket().deliver({ modems: roster("Harbor Cell") });
	flushSync();
	expect(liveName()).toContain("Harbor Cell");
	expect(liveName()).toBe("Harbor Cell · RM520N");
	deliverStatus({ linkTelemetry: sample(23) });
	deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
	expect(container.querySelector("[data-session-link-name]")?.textContent).toBe(
		"Northwind · RM520N → Harbor Cell · RM520N",
	);
	expect(
		container.querySelector('[data-testid="ingest-stats"]')?.textContent,
	).toMatch(/2\s+samples/);
});

const F8_MIXED_FALSE = {
	is_streaming: false,
	active_encode: null,
	engine_bitrate: null,
	preview_encoder_realized: null,
} as const;
const F8_RECOVERY_CONTROLS = [
	{ label: "Stop Stream", disabled: false },
	{ label: "Starting...", disabled: true },
] as const;

/** A real acknowledged Start with two superseded watchdog answers, never a stubbed reader. */
async function exhaustStart(
	container: HTMLElement,
	push: Record<string, unknown> = F8_MIXED_FALSE,
	streaming = false,
): Promise<void> {
	await fireEvent.click(button(container, "Start Stream"));
	await settle();
	answer("streaming.start", { success: true });
	await settle();
	await elapse(90_000);
	for (let read = 0; read < 2; read += 1) {
		expect(outstanding("status.getStatus")).toHaveLength(1);
		await elapse(1_100);
		deliverStatus(push);
		await settle();
		answer("status.getStatus", {
			is_streaming: streaming,
			stream_lifecycle: streaming ? "streaming" : "idle",
			ssh: true,
		});
		await settle();
	}
}

const F10_IDLE = [{ label: "Start Stream", disabled: false }] as const;

function deliverStartFailureNotice(attemptId: string, replay = false) {
	socket().deliver({
		notification: {
			replay,
			show: [
				{
					name: "stream_start_failed",
					type: "error",
					msg: `Background start failed: ${attemptId}`,
					params: { attemptId },
					is_dismissable: true,
					is_persistent: false,
					duration: 10,
				},
			],
		},
	});
}

function refuseStart(
	attemptId: string,
	phase: "connect" | "playing-wait" = "connect",
) {
	answer("streaming.start", {
		success: false,
		result: "failed",
		attemptId,
		failure: {
			attemptId,
			class: "start_timeout",
			phase,
			retriable: phase === "connect",
		},
	});
}

function latestRefusalAction() {
	const { componentProps } = vi.mocked(toast.error).mock.lastCall?.[1] ?? {};
	return componentProps?.primary as
		| { label: string; activate: () => boolean }
		| undefined;
}

describe("start refusal presentation across the socket", () => {
	beforeEach(() => {
		vi.mocked(toast.error).mockClear();
		clearNotifications();
	});

	afterEach(clearNotifications);

	it.each(["notice first", "reply first"] as const)(
		"shows one local failure with arrival order %s, ignoring exact replays",
		async (order) => {
			render(LayoutToastHost);
			const { container } = render(LiveView);
			await fireEvent.click(button(container, "Start Stream"));
			await settle();
			const attemptId = `paired-${order}`;
			if (order === "notice first") {
				deliverStartFailureNotice(attemptId);
				await settle();
				expect(toast.error).not.toHaveBeenCalled();
			}
			answer("streaming.start", {
				success: false,
				result: "failed",
				attemptId,
				failure: {
					attemptId,
					class: "engine_unavailable",
					phase: "connect",
					retriable: true,
				},
			});
			await settle();
			if (order === "reply first") deliverStartFailureNotice(attemptId);
			await settle();
			deliverStartFailureNotice(attemptId, true);
			await settle();
			expect(toast.error).toHaveBeenCalledTimes(1);
			expect(toast.error).toHaveBeenCalledWith(
				expect.stringContaining(en.live.startFailure.class.engine_unavailable),
				expect.anything(),
			);
		},
	);

	// One test, three attempts: the once-per-attempt toast claim outlives a test.
	it("a Start a person's or a profile switch's Stop cut short ends quietly; any other cancel still reports it", async () => {
		const { container } = render(LiveView);
		const cancelStart = async (
			stopCause?: "operator" | "reconfigure" | "engine_loss",
		) => {
			await fireEvent.click(button(container, "Start Stream"));
			await settle();
			answer("streaming.start", {
				success: false,
				result: "cancelled",
				attemptId: `cancelled-by-${stopCause}`,
				error: "START_CANCELLED",
				...(stopCause === undefined ? {} : { stopCause }),
			});
			await settle();
		};
		await cancelStart("operator");
		expect(toast.error).not.toHaveBeenCalled();
		// The device restarts on the new profile itself: nothing for the person to retry.
		await cancelStart("reconfigure");
		expect(toast.error).not.toHaveBeenCalled();
		await cancelStart("engine_loss");
		expect(toast.error).toHaveBeenCalledTimes(1);
		await cancelStart();
		expect(toast.error).toHaveBeenCalledTimes(2);
		expect(sentCount("streaming.start")).toBe(4);
	});

	it("keeps an unpaired device failure when the local Start reply is lost", async () => {
		render(LayoutToastHost);
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		deliverStartFailureNotice("unpaired");
		await settle();
		dropLink();
		await settle();
		expect(toast.error).toHaveBeenCalledExactlyOnceWith(
			"Background start failed: unpaired",
			expect.anything(),
		);
	});

	it("does not offer a retry for a timeout after the engine received Start", async () => {
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		refuseStart("late-timeout", "playing-wait");
		await settle();
		expect(latestRefusalAction()).toBeUndefined();
		expect(sentCount("streaming.start")).toBe(1);
	});

	it("does not dismiss the refusal when an unresolved Stop blocks its retry", async () => {
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		refuseStart("stop-pending-retry");
		await settle();
		const retry = latestRefusalAction()?.activate;
		expect(retry).toBeTypeOf("function");
		deliverStatus({ is_streaming: false, stream_lifecycle: "reconciling" });
		await fireEvent.click(button(container, "Stop Stream"));
		await settle();
		expect(retry?.()).toBe(false);
		await settle();
		expect(sentCount("streaming.start")).toBe(1);
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("rejects duplicate taps, taps during another Start, and an old refusal after a new one", async () => {
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		refuseStart("double-tap-original");
		await settle();
		const retry = latestRefusalAction()?.activate;
		expect(retry).toBeTypeOf("function");
		expect(retry?.()).toBe(true);
		expect(retry?.()).toBe(false);
		await settle();
		expect(sentCount("streaming.start")).toBe(2);
		refuseStart("double-tap-next");
		await settle();
		expect(retry?.()).toBe(false);
		await settle();
		expect(sentCount("streaming.start")).toBe(2);
	});

	it.each([119_999, 120_000])(
		"uses monotonic elapsed time for the same-generation repeat at %d ms",
		async (elapsed) => {
			const clock = vi.spyOn(performance, "now").mockReturnValue(100);
			try {
				const { container } = render(LiveView);
				await fireEvent.click(button(container, "Start Stream"));
				await settle();
				refuseStart(`clock-first-${elapsed}`);
				await settle();
				expect(latestRefusalAction()?.activate()).toBe(true);
				await settle();
				clock.mockReturnValue(100 + elapsed);
				refuseStart(`clock-second-${elapsed}`);
				await settle();
				expect(latestRefusalAction()).toMatchObject({
					label:
						elapsed < 120_000
							? en.live.startFailure.action.restartBox
							: en.live.startFailure.action.tryAgain,
				});
			} finally {
				clock.mockRestore();
			}
		},
	);

	it("does not persist the repeat when a running push wins before the reply", async () => {
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		refuseStart("running-first");
		await settle();
		expect(latestRefusalAction()?.activate()).toBe(true);
		await settle();
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		refuseStart("running-late-reply");
		await settle();
		expect(vi.mocked(toast.error)).toHaveBeenCalledTimes(1);
	});

	it.each(["starts and stops", "starts but fails"] as const)(
		"never revives an old retry after another client %s",
		async (activity) => {
			const { container } = render(LiveView);
			await fireEvent.click(button(container, "Start Stream"));
			await settle();
			refuseStart(`remote-${activity}`);
			await settle();
			const retry = latestRefusalAction();
			expect(retry?.label).toBe(en.live.startFailure.action.tryAgain);
			if (activity === "starts and stops") {
				deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			} else {
				deliverStatus({ is_streaming: false, stream_lifecycle: "starting" });
			}
			await settle();
			deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
			await settle();
			if (activity === "starts and stops") {
				await fireEvent.click(button(container, "Done"));
				await settle();
			}
			expect(button(container, "Start Stream").disabled).toBe(false);
			expect(retry?.activate()).toBe(false);
			expect(sentCount("streaming.start")).toBe(1);
		},
	);

	it("does not send a queued retry if the engine gate closes before its turn", async () => {
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		refuseStart("queued-lost-link");
		await settle();
		const write = sendCompositionWrite(
			{ composition_patch: { alpha: 0.5 } },
			() => false,
		);
		await settle();
		expect(latestRefusalAction()?.activate()).toBe(true);
		expect(sentCount("streaming.start")).toBe(1);
		device.engineUnavailable = true;
		await settle();
		answer("streaming.setConfig", { success: true });
		await write;
		await settle();
		expect(sentCount("streaming.start")).toBe(1);
	});

	it("returns focus from a dismissed refusal to Start without sending a second RPC", async () => {
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		refuseStart("recovery-ready");
		await settle();
		vi.mocked(toast.error).mock.lastCall?.[1]?.componentProps?.close();
		expect(document.activeElement).toBe(button(container, "Start Stream"));
		expect(sentCount("streaming.start")).toBe(1);
	});

	it.each(["before", "after"] as const)(
		"requires a fresh Start when the receiver changes %s the refusal",
		async (order) => {
			device.usePushedConfig = true;
			socket().deliver({
				config: {
					source: "cam-1",
					pipeline: "cam-1-pipe",
					srtla_addr: "192.0.2.1",
					max_br: 6000,
				},
			});
			const { container } = render(LiveView);
			await fireEvent.click(button(container, "Start Stream"));
			await settle();
			expect(outstanding("streaming.start")[0]?.input).toMatchObject({
				srtla_addr: "192.0.2.1",
			});
			const changeReceiver = async () => {
				socket().deliver({ config: { srtla_addr: "192.0.2.2" } });
				await settle();
			};
			if (order === "before") await changeReceiver();
			refuseStart(`changed-target-${order}`);
			await settle();
			if (order === "after") await changeReceiver();

			const start = button(container, "Start Stream");
			expect(start.disabled).toBe(false);
			const retry = latestRefusalAction();
			expect(retry?.label).toBe(en.live.startFailure.action.tryAgain);
			vi.mocked(toast.dismiss).mockClear();
			const admitted = retry?.activate();
			await settle();
			expect(sentCount("streaming.start")).toBe(1);
			expect(admitted).toBe(false);
			expect(toast.dismiss).not.toHaveBeenCalled();
			expect(
				vi.mocked(toast.error).mock.lastCall?.[1]?.componentProps?.logs,
			).toBeTypeOf("function");

			await fireEvent.click(start);
			await settle();
			expect(sentCount("streaming.start")).toBe(2);
			expect(outstanding("streaming.start")[0]?.input).toMatchObject({
				srtla_addr: "192.0.2.2",
			});
		},
	);

	it.each([{ srtla_addr: "192.0.2.2" }, { max_br: 8000 }])(
		"keeps the refusal and blocks a queued retry after config changes: %j",
		async (change) => {
			device.usePushedConfig = true;
			socket().deliver({
				config: {
					source: "cam-1",
					pipeline: "cam-1-pipe",
					srtla_addr: "192.0.2.1",
					max_br: 6000,
				},
			});
			const { container } = render(LiveView);
			await fireEvent.click(button(container, "Start Stream"));
			await settle();
			expect(sentCount("streaming.start")).toBe(1);
			refuseStart(`queued-old-config-${Object.keys(change)[0]}`);
			await settle();
			const write = sendCompositionWrite(
				{ composition_patch: { alpha: 0.5 } },
				() => false,
			);
			await settle();
			vi.mocked(toast.dismiss).mockClear();
			expect(latestRefusalAction()?.activate()).toBe(true);
			socket().deliver({ config: change });
			await settle();
			expect(button(container, "Start Stream").disabled).toBe(false);
			answer("streaming.setConfig", { success: true });
			await write;
			await settle();
			expect(sentCount("streaming.start")).toBe(1);
			expect(toast.dismiss).not.toHaveBeenCalled();
		},
	);

	it("keeps the original refusal and does not dismiss anything on a closing socket", async () => {
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		refuseStart("closing-before-send");
		await settle();
		vi.mocked(toast.dismiss).mockClear();
		socket().readyState = FakeWebSocket.CLOSING;
		latestRefusalAction()?.activate();
		await settle();
		expect(sentCount("streaming.start")).toBe(1);
		expect(toast.dismiss).not.toHaveBeenCalled();
		expect(toast.error).toHaveBeenCalledTimes(1);
	});

	it("does not lose an unrelated notice while correlating a local reply", async () => {
		render(LayoutToastHost);
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		deliverStartFailureNotice("unrelated-during-hold");
		await settle();
		deliverStartFailureNotice("our-notice-during-hold");
		await settle();
		refuseStart("our-notice-during-hold");
		await settle();
		expect(
			vi.mocked(toast.error).mock.calls.map(([message]) => message),
		).toEqual([
			expect.stringContaining(en.live.startFailure.class.start_timeout),
			"Background start failed: unrelated-during-hold",
		]);
	});
});

describe("Live Start admission over reconnect and update pushes", () => {
	const microphone = { id: "USB mic", kind: "device" };
	const video = {
		modes: [],
		supportsAudio: true,
		supportsResolutionOverride: false,
		supportsFramerateOverride: false,
		audioKind: "device",
		available: true,
	};
	const camera = {
		...video,
		id: "usb-cam",
		pipelineId: "usb-pipeline",
		origin: "capture",
		kind: "hdmi",
		displayName: "USB capture",
		devicePath: "/dev/video1",
	};
	const gateway = {
		rtmp: { service_active: true, url: "rtmp://192.0.2.1/live" },
		srt: null,
	};
	const update = (phase: string) => ({
		schema: 1,
		phase,
		progress: null,
		failure_reason: null,
		cellular_override_id: null,
	});

	function deliverStartInputs(source: Record<string, unknown>, config = {}) {
		socket().deliver({
			config: {
				pipeline: "stale-pipeline",
				relay_server: "fra",
				asrc: microphone.id,
				...config,
			},
			sources: { hardware: "rk3588", sources: [source] },
			capabilities: { encoder: {} },
			netif: { eth0: { tp: 0, ip: "192.0.2.2", enabled: true } },
		});
		flushSync();
	}

	it.each(["inline", "expanded", "unconfirmed"] as const)(
		"focuses the %s recovery target and never sends a blocked Retry",
		async (kind) => {
			session.realStartInputs = true;
			deliverStartInputs(camera);
			const { container } = render(LiveView);
			await fireEvent.click(button(container, "Start Stream"));
			await settle();
			refuseStart(`recovery-${kind}`);
			await settle();
			const retry = latestRefusalAction();
			expect(retry?.label).toBe(en.live.startFailure.action.tryAgain);
			if (kind === "unconfirmed") {
				deliverStatus({ stream_lifecycle: "reconciling" });
			} else {
				socket().deliver({
					netif: {},
					...(kind === "expanded" && { config: { relay_server: "" } }),
				});
			}
			await settle();
			if (kind === "expanded") {
				await fireEvent.click(button(container, "Show all"));
				await settle();
			}
			expect(retry?.activate()).toBe(false);
			const target =
				kind === "unconfirmed"
					? container.querySelector("h1")
					: within(
							kind === "expanded"
								? within(container).getByRole("region", {
										name: "Before you go live",
									})
								: getByTestId(container, "live-bar"),
						).getByRole("button", { name: en.live.goLive.fix.goNetwork });
			expect(target).toBeInstanceOf(HTMLElement);
			expect(document.activeElement).toBe(target);
			expect(sentCount("streaming.start")).toBe(1);
		},
	);

	it("rechecks a queued Retry when a current update starts", async () => {
		session.realStartInputs = true;
		deliverStartInputs(camera);
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		refuseStart("retry-update");
		await settle();
		const write = sendCompositionWrite(
			{ composition_patch: { alpha: 0.5 } },
			() => false,
		);
		await settle();
		expect(latestRefusalAction()?.activate()).toBe(true);
		expect(sentCount("streaming.start")).toBe(1);
		socket().deliver({ status: { update_orchestrator: update("committing") } });
		answer("streaming.setConfig", { success: true });
		await write;
		await settle();
		expect(sentCount("streaming.start")).toBe(1);
		expect(button(container, "Start Stream").disabled).toBe(true);
	});

	it.each([false, true])(
		"rechecks a Start behind a held composition write (update starts: %s)",
		async (blocked) => {
			session.realStartInputs = true;
			deliverStartInputs(camera);
			const { container } = render(LiveView);
			const write = sendCompositionWrite(
				{ composition_rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 } },
				() => false,
			);
			await settle();
			expect(sentCount("streaming.setConfig")).toBe(1);
			const start = button(container, "Start Stream");
			expect(start.disabled).toBe(false);
			await fireEvent.click(start);
			await settle();
			expect(sentCount("streaming.start")).toBe(0);
			expect(button(container, "Starting...").disabled).toBe(true);

			socket().deliver({
				status: blocked
					? { update_orchestrator: update("committing") }
					: { is_streaming: false, stream_lifecycle: "idle" },
			});
			answer("streaming.setConfig", { success: true });
			await write;
			await settle();
			expect(sentCount("streaming.start")).toBe(blocked ? 0 : 1);
			if (blocked) {
				expect(button(container, "Start Stream").disabled).toBe(true);
			} else {
				answer("streaming.start", { success: true });
				await settle();
			}
		},
	);

	it("does not reuse a usable gateway when reconnect delivers only idle", async () => {
		session.realStartInputs = true;
		const networkSource = {
			...video,
			id: "rtmp-feed",
			pipelineId: "rtmp-pipeline",
			origin: "network",
			kind: "rtmp",
			requiresGateway: "rtmp",
		};
		deliverStartInputs(networkSource, { source: networkSource.id });
		deliverStatus({ network_ingest: gateway });
		const { container, getByText } = render(LiveView);
		expect(controls(container)).toEqual(F10_IDLE);

		await reconnectAwaitingHydrate();
		deliverStartInputs(networkSource, { source: networkSource.id });
		deliverStatus({ stream_lifecycle: "idle" });
		button(container, "Start Stream").click();
		expect(sentCount("streaming.start")).toBe(0);
		expect(getByText("Checking readiness…", { selector: "p" })).toBeDefined();

		// Even a byte-equal push is new evidence on this link.
		deliverStatus({ network_ingest: gateway });
		expect(controls(container)).toEqual(F10_IDLE);
	});

	it.each([
		{
			audio_sources: [
				{ ...microphone, unavailable_reason: "engine_update_required" },
			],
		},
		{ asrcs: ["Other microphone"] },
	])(
		"does not reuse an unavailable microphone on a new link: %o",
		async (staleAudio) => {
			session.realStartInputs = true;
			deliverStartInputs(camera);
			deliverStatus(staleAudio);
			const { container } = render(LiveView);
			expect(button(container, "Start Stream").disabled).toBe(true);

			await reconnectAwaitingHydrate();
			deliverStartInputs(camera);
			deliverStatus({ stream_lifecycle: "idle" });
			expect(controls(container)).toEqual(F10_IDLE);
			// A current unavailable receipt can still block before the mic returns.
			deliverStatus(staleAudio);
			expect(button(container, "Start Stream").disabled).toBe(true);
			deliverStatus({ audio_sources: [microphone], asrcs: [microphone.id] });
			expect(controls(container)).toEqual(F10_IDLE);
		},
	);

	it("sends the sole camera ID and resolved pipeline without saving a config", async () => {
		session.realStartInputs = true;
		deliverStartInputs(camera);
		const { container } = render(LiveView);
		button(container, "Start Stream").click();
		await settle();
		expect(outstanding("streaming.start")).toEqual([
			expect.objectContaining({
				input: expect.objectContaining({
					source: "usb-cam",
					pipeline: "usb-pipeline",
				}),
			}),
		]);
		expect(sentCount("streaming.setConfig")).toBe(0);
		answer("streaming.start", { success: true });
		await settle();
	});

	it.each(["committing", "restarting-services"])(
		"vetoes Start while the current update band reports %s",
		async (phase) => {
			const { container, getByTestId, queryByTestId } = render(LiveView);
			deliverStatus({ update_orchestrator: update(phase) });
			expect(
				getByTestId("update-refusal-band").getAttribute("data-phase"),
			).toBe(phase);
			const start = button(container, "Start Stream");
			start.click();
			expect(sentCount("streaming.start")).toBe(0);
			expect(start.disabled).toBe(true);

			for (const admitting of ["downloading", "awaiting-idle"]) {
				deliverStatus({ update_orchestrator: update(admitting) });
				expect(queryByTestId("update-refusal-band")).toBeNull();
				expect(controls(container)).toEqual(F10_IDLE);
			}
			start.click();
			await settle();
			expect(sentCount("streaming.start")).toBe(1);
			answer("streaming.start", { success: true });
			await settle();
		},
	);

	it("withdraws a busy update on disconnect and does not carry it to the new link", async () => {
		session.realStartInputs = true;
		deliverStartInputs(camera);
		deliverStatus({ update_orchestrator: update("committing") });
		const { container, getByTestId, queryByTestId } = render(LiveView);
		expect(getByTestId("update-refusal-band").getAttribute("data-source")).toBe(
			"live",
		);
		await reconnectAwaitingHydrate();
		expect(queryByTestId("update-refusal-band")).toBeNull();
		deliverStartInputs(camera);
		deliverStatus({ stream_lifecycle: "idle" });
		expect(controls(container)).toEqual(F10_IDLE);
		expect(queryByTestId("update-refusal-band")).toBeNull();
		// The pending full read is older than this push for the update field.
		deliverStatus({ update_orchestrator: update("downloading") });
		answer("status.getStatus", { update_orchestrator: update("committing") });
		await settle();
		expect(controls(container)).toEqual(F10_IDLE);
		expect(queryByTestId("update-refusal-band")).toBeNull();
	});
});

describe("F11 real-socket Start timeout probe", () => {
	it.each(["later-live", "later-idle", "silent"] as const)(
		"retains uncertainty when the Start reply times out: %s",
		async (outcome) => {
			// Given an open, heartbeat-warm link with no Start reply or stream facts.
			const { container } = render(LiveView);
			await fireEvent.click(button(container, "Start Stream"));
			await settle();
			const generation = getStreamingAttemptGeneration();
			await elapse(75_000);
			await settle();
			const atTimeout = {
				controls: controls(container),
				band: band(container) !== null,
				optimism: getStreamingOptimismState(),
				reason: getStreamingStopReason() ?? null,
				unknown: startRecoveryUnknown(generation),
				claim: operatorStopUnresolved(),
				owner: latestStopOwner() ?? null,
				starts: sentCount("streaming.start"),
				stops: sentCount("streaming.stop"),
				reads: sentCount("status.getStatus"),
				header: header(container).replace(/\s+/g, " ").trim(),
				live: [
					...container.querySelectorAll('[aria-live], [role="status"]'),
				].map((region) => region.textContent?.replace(/\s+/g, " ").trim()),
			};
			// When the device later establishes live, establishes idle, or stays silent.
			await elapse(1_000);
			switch (outcome) {
				case "later-live":
					deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
					break;
				case "later-idle":
					deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
					break;
				case "silent":
					break;
				default: {
					const unreachable: never = outcome;
					throw new Error(`unexpected outcome ${unreachable}`);
				}
			}
			await elapse(44_000);
			await settle();
			console.info(
				"F11-PROBE",
				JSON.stringify({
					outcome,
					atTimeout,
					after: {
						controls: controls(container),
						band: band(container) !== null,
						optimism: getStreamingOptimismState(),
						unknown: startRecoveryUnknown(generation),
						claim: operatorStopUnresolved(),
						owner: latestStopOwner() ?? null,
						starts: sentCount("streaming.start"),
						stops: sentCount("streaming.stop"),
						reads: sentCount("status.getStatus"),
						header: header(container).replace(/\s+/g, " ").trim(),
						live: [
							...container.querySelectorAll('[aria-live], [role="status"]'),
						].map((region) => region.textContent?.replace(/\s+/g, " ").trim()),
					},
				}),
			);
			// Then timeout alone must not enable a second Start or erase its backstop.
			expect(atTimeout.controls).toEqual([
				{ label: "Starting...", disabled: true },
			]);
			expect(atTimeout.optimism).toBe("starting");
			expect(atTimeout.reason).toBeNull();
			expect(atTimeout.starts).toBe(1);
			expect(atTimeout.stops).toBe(0);
			expect(outstanding("streaming.start")).toHaveLength(0);
			switch (outcome) {
				case "later-live":
					expect(controls(container)).toEqual([
						{ label: "Stop Stream", disabled: false },
					]);
					expect(getStreamingOptimismState()).toBe("idle");
					expect(band(container)).toBeNull();
					expect(sentCount("status.getStatus")).toBe(0);
					break;
				case "later-idle":
					expect(controls(container)).toEqual([
						{ label: "Start Stream", disabled: false },
					]);
					expect(getStreamingOptimismState()).toBe("idle");
					expect(band(container)).toBeNull();
					expect(sentCount("status.getStatus")).toBe(0);
					break;
				case "silent":
					expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
					expect(getStreamingOptimismState()).toBe("starting");
					expect(startRecoveryUnknown(generation)).toBe(true);
					expect(
						getByTestId(container, "live-stop-status").getAttribute("role"),
					).toBe("status");
					expect(band(container)?.hasAttribute("aria-live")).toBe(false);
					expect(band(container)?.textContent).toContain(
						"The device can't confirm whether a stream is still running",
					);
					expect(header(container)).not.toContain("Not streaming");
					expect(sentCount("status.getStatus")).toBe(1);
					break;
				default: {
					const unreachable: never = outcome;
					throw new Error(`unexpected outcome ${unreachable}`);
				}
			}
			expect(sentCount("streaming.start")).toBe(1);
			expect(sentCount("streaming.stop")).toBe(0);
		},
	);
});

describe("F11 timeout recovery lifetime seams", () => {
	it("a latest Stop ack revokes a timed-out Start and its outstanding watchdog", async () => {
		// Given an unresolved failed Stop and a new timed-out Start's pending pull.
		const { container } = render(LiveView);
		await exhaustStart(container, { stream_lifecycle: "starting" });
		await stopUnconfirmedStream(container);
		await settle();
		deliverStatus(F8_MIXED_FALSE);
		await settle();
		reject("streaming.stop", "INTERNAL_ERROR");
		await settle();
		dispatchOverlappingStart();
		await elapse(75_000);
		await settle();
		const generation = getStreamingAttemptGeneration();
		await elapse(15_000);
		await settle();
		expect(outstanding("status.getStatus")).toHaveLength(1);
		// When the operator's Stop acknowledges and the old pull later answers.
		await stopUnconfirmedStream(container);
		await settle();
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "streaming",
		});
		await elapse(180_000);
		await settle();
		// Then revoked recovery cannot ingest, replace, or publish UNKNOWN.
		expect(getStreamingOptimismState()).toBe("idle");
		expect(startRecoveryUnknown(generation)).toBe(false);
		expect(getStatus()?.stream_lifecycle).toBe("starting");
		expect(getStatus()?.is_streaming).toBe(false);
		expect(sentCount("status.getStatus")).toBe(3);
		expect(sentCount("streaming.stop")).toBe(2);
	});

	it("a timeout from an older Start cannot mark the newer acknowledged Start lost", async () => {
		// Given a Start superseded by explicit Stop before its reply times out.
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await elapse(10_000);
		deliverStatus({ stream_lifecycle: "reconciling" });
		await settle();
		await stopUnconfirmedStream(container);
		await settle();
		answer("streaming.stop", { success: true, result: "stopped" });
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true }, "newest");
		await settle();
		const generation = getStreamingAttemptGeneration();
		// When the first Start's timeout precedes a fresh idle about this new attempt.
		await elapse(65_000);
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		// Then the acknowledged newer attempt is not treated as a lost reply.
		expect(generation).toBe(2);
		expect(getStreamingOptimismState()).toBe("starting");
		expect(startRecoveryUnknown(generation)).toBe(false);
		expect(controls(container)).toEqual([
			{ label: "Starting...", disabled: true },
		]);
		expect(getStreamingStopReason()).toBeUndefined();
	});

	it("a proven not-sent Start still reverts without scheduling recovery", async () => {
		// Given a rendered Start-ready device whose transport is no longer open.
		const { container } = render(LiveView);
		socket().readyState = FakeWebSocket.CLOSED;
		// When Start is pressed without dispatch.
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		await elapse(120_000);
		await settle();
		// Then positive non-dispatch proof still permits retry, not UNKNOWN.
		expect(getStreamingOptimismState()).toBe("idle");
		expect(controls(container)).toEqual([
			{ label: "Start Stream", disabled: false },
		]);
		expect(getStreamingStopReason()).toBe("WebSocket not connected");
		expect(band(container)).toBeNull();
		expect(sentCount("streaming.start")).toBe(0);
		expect(sentCount("status.getStatus")).toBe(0);
	});

	it("a timed-out Start survives failed reconnect hydration and has an explicit Stop escape", async () => {
		// Given a real Start timeout and a replaced authenticated link.
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await elapse(75_000);
		await settle();
		const generation = getStreamingAttemptGeneration();
		dropLink();
		await restoreLink();
		answer("auth.login", { success: true });
		await settle();
		// When both safety reads fail and the watchdog gets no answer.
		reject("streaming.getConfig", "INTERNAL_ERROR");
		reject("status.getStatus", "INTERNAL_ERROR");
		await elapse(45_000);
		await settle();
		// Then the retained attempt owns UNKNOWN, and only an explicit Stop dispatches.
		expect(startRecoveryUnknown(generation)).toBe(true);
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(sentCount("streaming.stop")).toBe(0);
		await stopUnconfirmedStream(container);
		await settle();
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
		expect(startRecoveryUnknown(generation)).toBe(false);
		expect(getStreamingOptimismState()).toBe("idle");
		expect(sentCount("streaming.stop")).toBe(1);
	});
});
const F10_STARTING = [{ label: "Starting...", disabled: true }] as const;
const F10_RETRY_STARTING = [
	{ label: "Stop Stream", disabled: false },
	{ label: "Starting...", disabled: true },
] as const;

// D284 paper oracle: S/R/E permutations × three settlements × two RPC outcomes.
// Each expected field is literal data, not a reducer reproducing production logic.
const F10_MATRIX = [
	[
		"SRE",
		"idle-push",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		3,
		true,
		F10_STARTING,
	],
	[
		"SER",
		"idle-push",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"RSE",
		"idle-push",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		3,
		true,
		F10_STARTING,
	],
	[
		"RES",
		"idle-push",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		3,
		true,
		F10_STARTING,
	],
	[
		"ESR",
		"idle-push",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"ERS",
		"idle-push",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"SRE",
		"idle-push",
		"error",
		true,
		"starting",
		"idle",
		F8_RECOVERY_CONTROLS,
		true,
		4,
		false,
		F8_RECOVERY_CONTROLS,
	],
	[
		"SER",
		"idle-push",
		"error",
		true,
		"starting",
		"idle",
		F8_RECOVERY_CONTROLS,
		true,
		4,
		false,
		F8_RECOVERY_CONTROLS,
	],
	[
		"RSE",
		"idle-push",
		"error",
		true,
		"starting",
		"idle",
		F8_RECOVERY_CONTROLS,
		true,
		4,
		false,
		F8_RECOVERY_CONTROLS,
	],
	[
		"RES",
		"idle-push",
		"error",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"ESR",
		"idle-push",
		"error",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"ERS",
		"idle-push",
		"error",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"SRE",
		"boolean-push",
		"ack",
		false,
		"idle",
		"starting",
		F10_STARTING,
		false,
		3,
		true,
		F10_STARTING,
	],
	[
		"SER",
		"boolean-push",
		"ack",
		false,
		"idle",
		"starting",
		F10_STARTING,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"RSE",
		"boolean-push",
		"ack",
		false,
		"idle",
		"starting",
		F10_STARTING,
		false,
		3,
		true,
		F10_STARTING,
	],
	[
		"RES",
		"boolean-push",
		"ack",
		false,
		"idle",
		"starting",
		F10_STARTING,
		false,
		3,
		true,
		F10_STARTING,
	],
	[
		"ESR",
		"boolean-push",
		"ack",
		false,
		"idle",
		"starting",
		F10_STARTING,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"ERS",
		"boolean-push",
		"ack",
		false,
		"idle",
		"starting",
		F10_STARTING,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"SRE",
		"boolean-push",
		"error",
		true,
		"starting",
		"starting",
		F8_RECOVERY_CONTROLS,
		true,
		4,
		false,
		F8_RECOVERY_CONTROLS,
	],
	[
		"SER",
		"boolean-push",
		"error",
		true,
		"starting",
		"starting",
		F8_RECOVERY_CONTROLS,
		true,
		4,
		false,
		F8_RECOVERY_CONTROLS,
	],
	[
		"RSE",
		"boolean-push",
		"error",
		true,
		"starting",
		"starting",
		F8_RECOVERY_CONTROLS,
		true,
		4,
		false,
		F8_RECOVERY_CONTROLS,
	],
	[
		"RES",
		"boolean-push",
		"error",
		false,
		"idle",
		"starting",
		STOP_AND_START,
		true,
		4,
		true,
		F10_RETRY_STARTING,
	],
	[
		"ESR",
		"boolean-push",
		"error",
		false,
		"idle",
		"starting",
		STOP_AND_START,
		true,
		4,
		true,
		F10_RETRY_STARTING,
	],
	[
		"ERS",
		"boolean-push",
		"error",
		false,
		"idle",
		"starting",
		STOP_AND_START,
		true,
		4,
		true,
		F10_RETRY_STARTING,
	],
	[
		"SRE",
		"idle-pull",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"SER",
		"idle-pull",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		5,
		true,
		F10_STARTING,
	],
	[
		"RSE",
		"idle-pull",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"RES",
		"idle-pull",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		4,
		true,
		F10_STARTING,
	],
	[
		"ESR",
		"idle-pull",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		5,
		true,
		F10_STARTING,
	],
	[
		"ERS",
		"idle-pull",
		"ack",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		5,
		true,
		F10_STARTING,
	],
	[
		"SRE",
		"idle-pull",
		"error",
		true,
		"starting",
		"idle",
		F8_RECOVERY_CONTROLS,
		true,
		5,
		false,
		F8_RECOVERY_CONTROLS,
	],
	[
		"SER",
		"idle-pull",
		"error",
		true,
		"starting",
		"idle",
		F8_RECOVERY_CONTROLS,
		true,
		5,
		false,
		F8_RECOVERY_CONTROLS,
	],
	[
		"RSE",
		"idle-pull",
		"error",
		true,
		"starting",
		"idle",
		F8_RECOVERY_CONTROLS,
		true,
		5,
		false,
		F8_RECOVERY_CONTROLS,
	],
	[
		"RES",
		"idle-pull",
		"error",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		5,
		true,
		F10_STARTING,
	],
	[
		"ESR",
		"idle-pull",
		"error",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		5,
		true,
		F10_STARTING,
	],
	[
		"ERS",
		"idle-pull",
		"error",
		false,
		"idle",
		"idle",
		F10_IDLE,
		false,
		5,
		true,
		F10_STARTING,
	],
] as const;

type F10Cell = (typeof F10_MATRIX)[number];

async function playF10Interleaving(cell: F10Cell): Promise<void> {
	for (const event of cell[0]) {
		switch (event) {
			case "S":
				switch (cell[1]) {
					case "idle-push":
						deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
						break;
					case "boolean-push":
						deliverStatus({ is_streaming: false });
						break;
					case "idle-pull": {
						const pending = pullStatusEvidence();
						await settle();
						answer(
							"status.getStatus",
							{ is_streaming: false, stream_lifecycle: "idle" },
							"newest",
						);
						await settle();
						const received = await pending;
						if (received === undefined)
							throw new Error("missing post-press idle pull");
						ingestPulledStatus(received.status, received.receipt);
						break;
					}
					default: {
						const unreachable: never = cell[1];
						throw new Error(`unexpected settlement ${unreachable}`);
					}
				}
				break;
			case "R":
				switch (cell[2]) {
					case "ack":
						answer("streaming.stop", { success: true, result: "stopped" });
						break;
					case "error":
						reject("streaming.stop", "INTERNAL_ERROR");
						break;
					default: {
						const unreachable: never = cell[2];
						throw new Error(`unexpected Stop outcome ${unreachable}`);
					}
				}
				break;
			case "E":
				for (
					let read = 0;
					read < 2 && outstanding("status.getStatus").length > 0;
					read += 1
				) {
					await elapse(1_100);
					deliverStatus(F8_MIXED_FALSE);
					await settle();
					answer("status.getStatus", {
						is_streaming: false,
						stream_lifecycle: "idle",
					});
					await settle();
				}
				break;
			default:
				throw new Error(`unexpected interleaving event ${event}`);
		}
		await settle();
	}
}

describe("F10 exhaustive Stop settlement/result/exhaustion permutations", () => {
	it.each(
		F10_MATRIX.map((cell) => ({
			order: cell[0],
			settlement: cell[1],
			outcome: cell[2],
			cell,
		})),
	)(
		"D284 order=$order settlement=$settlement Stop=$outcome",
		async ({ cell }) => {
			// Given the original two-attempt transcript and the second Start's first read.
			const { container } = render(LiveView);
			await exhaustStart(container, { stream_lifecycle: "starting" });
			await stopUnconfirmedStream(container);
			await settle();
			deliverStatus(F8_MIXED_FALSE);
			await settle();
			reject("streaming.stop", "INTERNAL_ERROR");
			await settle();
			dispatchOverlappingStart();
			await settle();
			answer("streaming.start", { success: true });
			await settle();
			const generation = getStreamingAttemptGeneration();
			await elapse(90_000);
			await stopUnconfirmedStream(container);
			await settle();
			// When S, R and E are delivered in this literal permutation.
			await playF10Interleaving(cell);
			await elapse(180_000);
			await settle();
			// Then the paper oracle owns state, held facts, controls and the whole ledger.
			expect({
				unknown: startRecoveryUnknown(generation),
				optimism: getStreamingOptimismState(),
				lifecycle: getStatus()?.stream_lifecycle,
				phase: getOperationPhase(KEY),
				controls: controls(container),
				band: band(container) !== null,
				reads: sentCount("status.getStatus"),
				stops: sentCount("streaming.stop"),
				starts: sentCount("streaming.start"),
			}).toEqual({
				unknown: cell[3],
				optimism: cell[4],
				lifecycle: cell[5],
				phase: "idle",
				controls: cell[6],
				band: cell[7],
				reads: cell[8],
				stops: 2,
				starts: 2,
			});
			expect(outstanding("status.getStatus")).toHaveLength(0);
			expect(FakeWebSocket.log).toHaveLength(cell[8] + 4);
			if (cell[9]) {
				dispatchOverlappingStart();
				await settle();
				answer("streaming.start", { success: true });
				await settle();
				expect(getStreamingAttemptGeneration()).toBe(generation + 1);
				expect(startRecoveryUnknown(generation)).toBe(false);
				expect(startRecoveryUnknown(generation + 1)).toBe(false);
				expect(getStreamingOptimismState()).toBe("starting");
				expect(sentCount("streaming.start")).toBe(3);
			}
			expect(controls(container)).toEqual(cell[10]);
			expect(sentCount("streaming.stop")).toBe(2);
			expect(sentCount("status.getStatus")).toBe(cell[8]);
		},
	);
});

// A lost (not acknowledged) Start can be settled by fresh idle after the loss.
// Six error/S-before-E rows and two SER ack read counts differ from D284.
const F11_LOST_IDLE = [
	["SRE", "idle-push", "error", 3],
	["SER", "idle-push", "error", 3],
	["RSE", "idle-push", "error", 3],
	["SRE", "idle-pull", "error", 4],
	["SER", "idle-pull", "error", 4],
	["RSE", "idle-pull", "error", 4],
	["SER", "idle-push", "ack", 3],
	["SER", "idle-pull", "ack", 4],
] as const;

describe("F11 Start-reply timeout dimension of the 36-cell Stop matrix", () => {
	it.each(
		F10_MATRIX.map((cell) => ({
			order: cell[0],
			settlement: cell[1],
			outcome: cell[2],
			cell,
		})),
	)(
		"timeout order=$order settlement=$settlement Stop=$outcome",
		async ({ cell }) => {
			// Given the retained two-attempt transcript, but Start #2 loses its reply.
			const { container } = render(LiveView);
			await exhaustStart(container, { stream_lifecycle: "starting" });
			await stopUnconfirmedStream(container);
			await settle();
			deliverStatus(F8_MIXED_FALSE);
			await settle();
			reject("streaming.stop", "INTERNAL_ERROR");
			await settle();
			dispatchOverlappingStart();
			await settle();
			const generation = getStreamingAttemptGeneration();
			await elapse(75_000);
			await settle();
			expect(outstanding("streaming.start")).toHaveLength(0);
			expect(getStreamingOptimismState()).toBe("starting");
			await elapse(15_000);
			await stopUnconfirmedStream(container);
			await settle();
			// When the same literal S/R/E permutation is delivered after the timeout.
			await playF10Interleaving(cell);
			await elapse(180_000);
			await settle();
			const lostIdle = F11_LOST_IDLE.find(
				(row) => row[0] === cell[0] && row[1] === cell[1] && row[2] === cell[2],
			);
			const expected =
				lostIdle === undefined
					? {
							unknown: cell[3],
							optimism: cell[4],
							controls: cell[6],
							band: cell[7],
							reads: cell[8],
							next: cell[9],
							nextControls: cell[10],
						}
					: {
							unknown: false,
							optimism: "idle",
							controls: cell[5] === "starting" ? F10_STARTING : F10_IDLE,
							band: false,
							reads: lostIdle[3],
							next: true,
							nextControls: F10_STARTING,
						};
			// Then the paper table, not the production reducer, owns the outcome.
			expect({
				unknown: startRecoveryUnknown(generation),
				optimism: getStreamingOptimismState(),
				lifecycle: getStatus()?.stream_lifecycle,
				phase: getOperationPhase(KEY),
				controls: controls(container),
				band: band(container) !== null,
				reads: sentCount("status.getStatus"),
				stops: sentCount("streaming.stop"),
				starts: sentCount("streaming.start"),
			}).toEqual({
				unknown: expected.unknown,
				optimism: expected.optimism,
				lifecycle: cell[5],
				phase: "idle",
				controls: expected.controls,
				band: expected.band,
				reads: expected.reads,
				stops: 2,
				starts: 2,
			});
			expect(outstanding("status.getStatus")).toHaveLength(0);
			if (expected.next) {
				dispatchOverlappingStart();
				await settle();
				answer("streaming.start", { success: true });
				await settle();
				expect(getStreamingAttemptGeneration()).toBe(generation + 1);
				expect(getStreamingOptimismState()).toBe("starting");
			}
			expect(controls(container)).toEqual(expected.nextControls);
			expect(sentCount("streaming.stop")).toBe(2);
			expect(sentCount("status.getStatus")).toBe(expected.reads);
		},
	);
});

describe("F9 Stop acknowledgement owns the captured Start lifetime", () => {
	it("a same-attempt Stop ack before read exhaustion must not create recovery UNKNOWN", async () => {
		// Given the reviewer's first exhausted Start and an independent failed Stop claim.
		const { container } = render(LiveView);
		await exhaustStart(container, { stream_lifecycle: "starting" });
		await stopUnconfirmedStream(container);
		await settle();
		deliverStatus(F8_MIXED_FALSE);
		await settle();
		expect(getStreamingOptimismState()).toBe("idle");
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(false);
		reject("streaming.stop", "INTERNAL_ERROR");
		await settle();
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(controls(container)).toEqual(STOP_AND_START);
		dispatchOverlappingStart();
		await settle();
		answer("streaming.start", { success: true });
		await settle();
		const generation = getStreamingAttemptGeneration();
		await elapse(90_000);
		expect(outstanding("status.getStatus")).toHaveLength(1);
		// When this generation's latest Stop acknowledges before the first recovery answer.
		await stopUnconfirmedStream(container);
		await settle();
		expect(getOperationPhase(KEY)).toBe("pending");
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
		expect(getOperationPhase(KEY)).toBe("pending");
		await elapse(1_100);
		deliverStatus(F8_MIXED_FALSE);
		await settle();
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		if (outstanding("status.getStatus").length > 0) {
			await elapse(1_100);
			deliverStatus(F8_MIXED_FALSE);
			await settle();
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
			});
			await settle();
		}
		await elapse(180_000);
		// Then the revoked cycle requests no replacement and cannot manufacture UNKNOWN.
		expect(startRecoveryUnknown(generation)).toBe(false);
		expect(getStreamingOptimismState()).toBe("idle");
		expect(getStatus()?.stream_lifecycle).toBe("starting");
		expect(getOperationPhase(KEY)).toBe("idle");
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual([
			{ label: "Starting...", disabled: true },
		]);
		expect(FakeWebSocket.log.map((r) => r.path)).toEqual([
			"streaming.start",
			"status.getStatus",
			"status.getStatus",
			"streaming.stop",
			"streaming.start",
			"status.getStatus",
			"streaming.stop",
		]);
	});

	it.each(["before", "after"] as const)(
		"simple Stop acknowledgement %s exhaustion settles its attempt",
		async (ack) => {
			// Given a reachable band from an ordinary failed Stop, not a fabricated recovery record.
			const { container } = render(LiveView);
			deliverStatus({ stream_lifecycle: "stop_failed" });
			await settle();
			await stopUnconfirmedStream(container);
			await settle();
			reject("streaming.stop", "INTERNAL_ERROR");
			await settle();
			deliverStatus({ stream_lifecycle: "starting" });
			await settle();
			dispatchOverlappingStart();
			await settle();
			answer("streaming.start", { success: true });
			await settle();
			const generation = getStreamingAttemptGeneration();
			await elapse(90_000);
			await elapse(1_100);
			deliverStatus(F8_MIXED_FALSE);
			await settle();
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
			});
			await settle();
			expect(outstanding("status.getStatus")).toHaveLength(1);
			// When Stop acknowledges on either side of the second read's exhaustion.
			await stopUnconfirmedStream(container);
			await settle();
			if (ack === "before") {
				answer("streaming.stop", { success: true, result: "stopped" });
				await settle();
			}
			await elapse(1_100);
			deliverStatus(F8_MIXED_FALSE);
			await settle();
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
			});
			await settle();
			if (ack === "after") {
				expect(startRecoveryUnknown(generation)).toBe(true);
				expect(band(container)?.textContent).toContain(
					"Stream state not confirmed",
				);
				answer("streaming.stop", { success: true, result: "stopped" });
				await settle();
			}
			// Then Stop settles the attempt, not the operation or held backend lifecycle.
			expect(getOperationPhase(KEY)).toBe("pending");
			expect(getStreamingOptimismState()).toBe("idle");
			expect(getStatus()?.stream_lifecycle).toBe("starting");
			expect(startRecoveryUnknown(generation)).toBe(false);
			expect(band(container)).toBeNull();
			expect(controls(container)).toEqual([
				{ label: "Starting...", disabled: true },
			]);
			await elapse(180_000);
			expect(getOperationPhase(KEY)).toBe("idle");
			expect(startRecoveryUnknown(generation)).toBe(false);
			expect(sentCount("status.getStatus")).toBe(2);
			expect(sentCount("streaming.stop")).toBe(2);
		},
	);

	for (const exhaustion of ["before", "after"] as const) {
		for (const outcome of ["ack", "error"] as const) {
			for (const nextStart of [false, true]) {
				it(`matrix exhaustion=${exhaustion} Stop=${outcome} nextStart=${nextStart}`, async () => {
					// Given Start #1 exhaustion, failed Stop #1 and a naturally reachable Start #2 band.
					const { container } = render(LiveView);
					await exhaustStart(container, { stream_lifecycle: "starting" });
					await stopUnconfirmedStream(container);
					await settle();
					deliverStatus(F8_MIXED_FALSE);
					await settle();
					reject("streaming.stop", "INTERNAL_ERROR");
					await settle();
					dispatchOverlappingStart();
					await settle();
					answer("streaming.start", { success: true });
					await settle();
					const generation = getStreamingAttemptGeneration();
					await elapse(90_000);
					await stopUnconfirmedStream(container);
					await settle();
					const reply = async () => {
						if (outcome === "ack")
							answer("streaming.stop", { success: true, result: "stopped" });
						else reject("streaming.stop", "INTERNAL_ERROR");
						await settle();
					};
					// When the Stop result is before/after the current watchdog's exhausted budget.
					if (exhaustion === "after") await reply();
					const reads = exhaustion === "after" && outcome === "ack" ? 1 : 2;
					for (let read = 0; read < reads; read += 1) {
						await elapse(1_100);
						deliverStatus(F8_MIXED_FALSE);
						await settle();
						answer("status.getStatus", {
							is_streaming: false,
							stream_lifecycle: "idle",
						});
						await settle();
					}
					if (exhaustion === "before") await reply();
					// Then failure preserves UNKNOWN; acknowledgement revokes the captured cycle.
					expect(getOperationPhase(KEY)).toBe(
						outcome === "ack" ? "pending" : "failed",
					);
					expect(startRecoveryUnknown(generation)).toBe(outcome === "error");
					expect(getStreamingOptimismState()).toBe(
						outcome === "ack" ? "idle" : "starting",
					);
					expect(getStatus()?.stream_lifecycle).toBe("starting");
					expect(controls(container)).toEqual(
						outcome === "ack"
							? [{ label: "Starting...", disabled: true }]
							: F8_RECOVERY_CONTROLS,
					);
					if (outcome === "error")
						expect(band(container)?.textContent).toContain(
							"Stream state not confirmed",
						);
					else expect(band(container)).toBeNull();
					if (nextStart) {
						// Failed Stop needs independent affirmative evidence before retry is possible.
						if (outcome === "error") {
							deliverStatus(F8_MIXED_FALSE);
							await settle();
						}
						dispatchOverlappingStart();
						await settle();
						answer("streaming.start", { success: true });
						await settle();
						expect(getStreamingAttemptGeneration()).toBe(generation + 1);
						expect(startRecoveryUnknown(generation + 1)).toBe(false);
						expect(getStreamingOptimismState()).toBe("starting");
					}
					expect(sentCount("status.getStatus")).toBe(2 + reads);
					expect(sentCount("streaming.stop")).toBe(2);
					expect(sentCount("streaming.start")).toBe(nextStart ? 3 : 2);
				});
			}
		}
	}

	it("an old Stop owner's acknowledgement before exhaustion cannot revoke the retry's Start", async () => {
		// Given an unresolved claim keeps Stop reachable for a new Start watchdog.
		const { container } = render(LiveView);
		await exhaustStart(container, { stream_lifecycle: "starting" });
		await stopUnconfirmedStream(container);
		await settle();
		deliverStatus(F8_MIXED_FALSE);
		await settle();
		reject("streaming.stop", "INTERNAL_ERROR");
		await settle();
		dispatchOverlappingStart();
		await settle();
		answer("streaming.start", { success: true });
		await settle();
		await elapse(90_000);
		await stopUnconfirmedStream(container);
		await settle();
		await elapse(16_100);
		expect(getOperationPhase(KEY)).toBe("timed_out");
		await stopUnconfirmedStream(container);
		await settle();
		// When the earlier request still within its real 30 s client budget acknowledges.
		answer("streaming.stop", { success: true, result: "stopped" }, "oldest");
		await settle();
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(getStreamingOptimismState()).toBe("starting");
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(false);
		expect(controls(container)).toEqual([
			{ label: "Stopping...", disabled: true },
			{ label: "Starting...", disabled: true },
		]);
		for (let read = 0; read < 2; read += 1) {
			await elapse(1_100);
			deliverStatus(F8_MIXED_FALSE);
			await settle();
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
			});
			await settle();
		}
		// Then only the latest explicit owner's acknowledgement settles the captured attempt.
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(true);
		expect(band(container)?.textContent).toContain(
			"Stream state not confirmed",
		);
		answer("streaming.stop", { success: true, result: "stopped" }, "newest");
		await settle();
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(false);
		expect(getStreamingOptimismState()).toBe("idle");
		expect(getStatus()?.stream_lifecycle).toBe("starting");
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual([
			{ label: "Starting...", disabled: true },
		]);
		expect(sentCount("status.getStatus")).toBe(4);
		expect(sentCount("streaming.stop")).toBe(3);
	});

	it("an old Stop generation acknowledgement cannot revoke a newer Start or its later record", async () => {
		// Given an old Stop still awaiting its real request-id-selected reply.
		const { container } = render(LiveView);
		await exhaustStart(container, { stream_lifecycle: "starting" });
		await stopUnconfirmedStream(container);
		await settle();
		deliverStatus(F8_MIXED_FALSE);
		await settle();
		const oldGeneration = getStreamingAttemptGeneration();
		dispatchOverlappingStart();
		await settle();
		answer("streaming.start", { success: true });
		await settle();
		const generation = getStreamingAttemptGeneration();
		expect(generation).toBe(oldGeneration + 1);
		// When the latest Stop owner's reply arrives, but its captured Start generation is old.
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(getStreamingOptimismState()).toBe("starting");
		expect(getStatus()?.stream_lifecycle).toBe("starting");
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual([
			{ label: "Starting...", disabled: true },
		]);
		await elapse(90_000);
		for (let read = 0; read < 2; read += 1) {
			await elapse(1_100);
			deliverStatus(F8_MIXED_FALSE);
			await settle();
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
			});
			await settle();
		}
		// Then neither the old acknowledgement nor an old record clearer owns this newer record.
		clearStartRecoveryUnknown(oldGeneration);
		expect(startRecoveryUnknown(generation)).toBe(true);
		expect(getStreamingOptimismState()).toBe("starting");
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(sentCount("status.getStatus")).toBe(4);
		expect(sentCount("streaming.stop")).toBe(1);
	});
});

describe("F8 bounded Start recovery escape", () => {
	it.each([false, true])(
		"mixed false stream nudges retain Start escape %s",
		async (streaming) => {
			// Given an acknowledged Start without its confirming push.
			const { container } = render(LiveView);
			// When real mixed producer nudges supersede both successful answers.
			await exhaustStart(container, F8_MIXED_FALSE, streaming);
			expect(sentCount("streaming.stop")).toBe(0);
			await elapse(180_000);
			// Then the read budget ends in explicit UNKNOWN, not idle or an automatic Stop.
			expect(band(container)).not.toBeNull();
			expect(band(container)?.textContent).toContain(
				"Stream state not confirmed",
			);
			expect(band(container)?.textContent).toContain(
				"The device can't confirm whether a stream is still running, so starting a stream and installing updates are paused. Stop the stream to end anything that may still be running; both resume once the device confirms it has stopped.",
			);
			expect(getStreamingOptimismState()).toBe("starting");
			expect(getStatus()?.stream_lifecycle).toBe("idle");
			expect(getStatus()?.is_streaming).toBe(false);
			expect(getStatus()?.ssh).toBe(true);
			expect(getOperationPhase(KEY)).toBe("idle");
			expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
			expect(header(container)).not.toContain("Not streaming");
			expect(FakeWebSocket.log.map((r) => r.path)).toEqual([
				"streaming.start",
				"status.getStatus",
				"status.getStatus",
			]);
		},
	);

	it.each([
		["same-value false", { is_streaming: false }, "idle"],
		["lifecycle only", { stream_lifecycle: "starting" }, "starting"],
		[
			"mixed lifecycle",
			{ stream_lifecycle: "starting", active_encode: null },
			"starting",
		],
	] as const)(
		"%s supersession retains the same escape",
		async (_, push, held) => {
			// Given the real Live cockpit and a naturally partial stream-fact footprint.
			const { container } = render(LiveView);
			// When both recovery answers are stream-superseded.
			await exhaustStart(container, push);
			// Then the positive answers cannot settle, but an operator Stop is reachable.
			expect(band(container)).not.toBeNull();
			expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
			expect(getStreamingOptimismState()).toBe("starting");
			expect(getStatus()?.stream_lifecycle).toBe(held);
			expect(sentCount("status.getStatus")).toBe(2);
			expect(sentCount("streaming.stop")).toBe(0);
		},
	);

	it("an explicit acknowledged Stop clears exhausted Start and permits another Start", async () => {
		// Given an exhausted Start, still held idle with no positive post-record evidence.
		const { container } = render(LiveView);
		await exhaustStart(container);
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		// When the operator presses the band's real Stop and its own reply acknowledges it.
		await stopUnconfirmedStream(container);
		await settle();
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(controls(container)).toEqual([
			{ label: "Stopping...", disabled: true },
			{ label: "Starting...", disabled: true },
		]);
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
		// Then no held lifecycle rewrite is needed; this owner's positive Stop frees Start.
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(getStreamingOptimismState()).toBe("idle");
		expect(getStatus()?.stream_lifecycle).toBe("idle");
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual([
			{ label: "Start Stream", disabled: false },
		]);
		expect(sentCount("streaming.stop")).toBe(1);
		expect(sentCount("status.getStatus")).toBe(2);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		expect(sentCount("streaming.start")).toBe(2);
		expect(band(container)).toBeNull();
	});

	it.each([
		[
			"live",
			{ is_streaming: true, stream_lifecycle: "streaming" },
			"streaming",
			"Stop Stream",
		],
		[
			"idle",
			{ is_streaming: false, stream_lifecycle: "idle" },
			"idle",
			"Start Stream",
		],
		[
			"idle lifecycle only",
			{ stream_lifecycle: "idle" },
			"idle",
			"Start Stream",
		],
		["idle boolean only", F8_MIXED_FALSE, "idle", "Start Stream"],
	] as const)(
		"admissible %s push settles exhausted Start without Stop",
		async (_, push, held, label) => {
			// Given an explicit recovery-unknown record after the bounded budget.
			const { container } = render(LiveView);
			await exhaustStart(container);
			expect(band(container)).not.toBeNull();
			// When genuinely later current-link stream facts say live or idle.
			deliverStatus(push);
			await settle();
			// Then the record and matching optimism clear, not backend history or another attempt.
			expect(getStreamingOptimismState()).toBe("idle");
			expect(getStatus()?.stream_lifecycle).toBe(held);
			expect(band(container)).toBeNull();
			expect(controls(container)).toEqual([{ label, disabled: false }]);
			expect(sentCount("streaming.stop")).toBe(0);
			expect(sentCount("status.getStatus")).toBe(2);
		},
	);

	it("a superseded post-record pull cannot clear recovery through disjoint hydration", async () => {
		// Given an exhausted Start and a further explicit status observation.
		const { container } = render(LiveView);
		await exhaustStart(container);
		const pending = pullStatusEvidence();
		// When both replies carry idle but follow newer non-settling stream facts.
		for (let read = 0; read < 2; read += 1) {
			deliverStatus({ stream_lifecycle: "starting" });
			await settle();
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
				ssh: false,
			});
			await settle();
		}
		expect(await pending).toBeUndefined();
		// Then unrelated supplied SSH still hydrates, but UNKNOWN remains actionable.
		expect(getStatus()?.ssh).toBe(false);
		expect(getStatus()?.stream_lifecycle).toBe("starting");
		expect(getStreamingOptimismState()).toBe("starting");
		expect(band(container)).not.toBeNull();
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(sentCount("status.getStatus")).toBe(4);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("remount and failed reconnect reads preserve the exhausted Start escape", async () => {
		// Given recovery UNKNOWN, then the destination component is removed.
		const first = render(LiveView);
		await exhaustStart(first.container);
		first.unmount();
		await settle();
		// When a replacement link's config and status reads fail before Live remounts.
		resetState();
		await reconnectAwaitingHydrate();
		reject("streaming.getConfig", "INTERNAL_ERROR");
		reject("status.getStatus", "INTERNAL_ERROR");
		await settle();
		const { container } = render(LiveView);
		await settle();
		// Then uncertainty survives component and socket lifetimes, with no automatic Stop.
		expect(band(container)).not.toBeNull();
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(getStreamingOptimismState()).toBe("starting");
		expect(sentCount("status.getStatus")).toBe(3);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("admissible reconnect idle settles while Live is unmounted despite config failure", async () => {
		// Given exhaustion preserved outside the destination component.
		const first = render(LiveView);
		await exhaustStart(first.container);
		first.unmount();
		await settle();
		// When the replacement link supplies independent positive idle evidence.
		await reconnectAwaitingHydrate();
		reject("streaming.getConfig", "INTERNAL_ERROR");
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		// Then settlement is store-owned, not a mounted-component side effect.
		expect(getStreamingOptimismState()).toBe("idle");
		const { container } = render(LiveView);
		await settle();
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual([
			{ label: "Start Stream", disabled: false },
		]);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("failed watchdog evidence also ends in an operator-actionable unknown", async () => {
		// Given acknowledged Start without a confirming push.
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true });
		await elapse(90_000);
		// When the actual read fails rather than being superseded.
		reject("status.getStatus", "INTERNAL_ERROR");
		await settle();
		// Then failure is not idle; a manual Stop is available without more reads.
		expect(band(container)).not.toBeNull();
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(getStreamingOptimismState()).toBe("starting");
		expect(sentCount("status.getStatus")).toBe(1);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it.each([false, true])(
		"an admissible post-record pull settles Start %s",
		async (streaming) => {
			// Given UNKNOWN and a fresh actual-client observation dispatched after its claim.
			const { container } = render(LiveView);
			await exhaustStart(container);
			const pending = pullStatusEvidence();
			// When this read has no intervening stream-fact push.
			answer("status.getStatus", {
				is_streaming: streaming,
				stream_lifecycle: streaming ? "streaming" : "idle",
			});
			const received = await pending;
			if (received === undefined)
				throw new Error("post-record read must be admissible");
			ingestPulledStatus(received.status, received.receipt);
			await settle();
			// Then both ownership and overlay settle without automatic Stop.
			expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(false);
			expect(getStreamingOptimismState()).toBe("idle");
			expect(band(container)).toBeNull();
			expect(controls(container)).toEqual([
				{ label: streaming ? "Stop Stream" : "Start Stream", disabled: false },
			]);
			expect(sentCount("status.getStatus")).toBe(3);
			expect(sentCount("streaming.stop")).toBe(0);
		},
	);

	it("an older generation cannot write or clear the second exhausted attempt", async () => {
		// Given two real exhausted attempts, separated by the first owner's acknowledged Stop.
		const { container } = render(LiveView);
		await exhaustStart(container);
		const old = getStreamingAttemptGeneration();
		await stopUnconfirmedStream(container);
		await settle();
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
		await exhaustStart(container);
		const current = getStreamingAttemptGeneration();
		expect(current).toBe(old + 1);
		expect(startRecoveryUnknown(current)).toBe(true);
		// When stale callers reach the record's own API, not merely a timer wrapper.
		noteStartRecoveryUnknown(old);
		clearStartRecoveryUnknown(old);
		noteLostStartReply(old);
		noteLostStartReply(current);
		await settle();
		// Then only the second generation still owns the escape and may be settled.
		expect(startRecoveryUnknown(current)).toBe(true);
		expect(startRecoveryUnknown(old)).toBe(false);
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(sentCount("status.getStatus")).toBe(4);
		expect(sentCount("streaming.stop")).toBe(1);
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		expect(startRecoveryUnknown(current)).toBe(false);
		expect(getStreamingOptimismState()).toBe("idle");
	});

	it("only the latest explicit Stop owner's acknowledgement can clear exhausted Start", async () => {
		// Given UNKNOWN and a Stop reply outliving the TTL plus its next periodic sweep.
		const { container } = render(LiveView);
		await exhaustStart(container);
		await stopUnconfirmedStream(container);
		await settle();
		await elapse(16_100);
		expect(getOperationPhase(KEY)).toBe("timed_out");
		expect(band(container)?.textContent).toContain(NOT_CONFIRMED);
		await stopUnconfirmedStream(container);
		await settle();
		// When the earlier request acknowledges while the latest claim is still pending.
		answer("streaming.stop", { success: true, result: "stopped" }, "oldest");
		await settle();
		// Then the earlier owner clears neither this record nor matching Start optimism.
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(true);
		expect(getStreamingOptimismState()).toBe("starting");
		expect(band(container)).not.toBeNull();
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(getByTestId(container, "live-stop-status").textContent).toBe(
			"Stopping...",
		);
		answer("streaming.stop", { success: true, result: "stopped" }, "newest");
		await settle();
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(false);
		expect(getStreamingOptimismState()).toBe("idle");
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual([
			{ label: "Start Stream", disabled: false },
		]);
		expect(sentCount("streaming.stop")).toBe(2);
		expect(sentCount("status.getStatus")).toBe(2);
	});

	it("failed explicit Stop and remount retain the Start record and an enabled retry", async () => {
		// Given exhausted Start and the operator's one explicit Stop.
		const first = render(LiveView);
		await exhaustStart(first.container);
		await fireEvent.click(button(first.container, "Stop Stream"));
		await settle();
		// When the device explicitly fails Stop and the Live component is replaced.
		answer("streaming.stop", STOP_FAILED_REPLY);
		await settle();
		first.unmount();
		const { container } = render(LiveView);
		await settle();
		// Then failure is honest and retry remains reachable without any new request.
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(true);
		expect(getStreamingOptimismState()).toBe("starting");
		expect(band(container)?.textContent).toContain(FAILED);
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(getByTestId(container, "live-stop-status").textContent).toBe(
			NOT_CONFIRMED,
		);
		expect(sentCount("streaming.stop")).toBe(1);
		expect(sentCount("status.getStatus")).toBe(2);
	});

	it("an old watchdog's undefined answer cannot mark a newer starting attempt unknown", async () => {
		// Given a first watchdog awaiting a real reply, then positive settlement and a new Start.
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true });
		await elapse(90_000);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await settle();
		await endLiveStream(container);
		await settle();
		answer("streaming.stop", { success: true, result: "stopped" });
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		await fireEvent.click(button(container, "Done"));
		await settle();
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		// When the old request answers after its action lifetime was invalidated.
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		// Then it cannot write or settle any recovery record for the new attempt.
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(false);
		expect(band(container)).toBeNull();
		expect(getStreamingOptimismState()).toBe("starting");
		expect(controls(container)).toEqual([
			{ label: "Starting...", disabled: true },
		]);
		expect(FakeWebSocket.log.map((r) => r.path)).toEqual([
			"streaming.start",
			"status.getStatus",
			"streaming.stop",
			"streaming.start",
		]);
	});

	it("non-settling lifecycle pushes preserve recovery ownership and Start optimism", async () => {
		// Given a Start whose bounded reads exhausted evidence.
		const { container } = render(LiveView);
		await exhaustStart(container);
		const generation = getStreamingAttemptGeneration();
		// When the producer explicitly reports uncertainty, not idle or live.
		for (const lifecycle of [
			"reconciling",
			"stop_failed",
			"starting",
			"stopping",
		] as const) {
			deliverStatus({ stream_lifecycle: lifecycle });
			await settle();
			// Then that uncertainty cannot clear this matching record or optimism.
			expect(startRecoveryUnknown(generation)).toBe(true);
			expect(getStreamingOptimismState()).toBe("starting");
			expect(band(container)).not.toBeNull();
			expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		}
		expect(sentCount("streaming.stop")).toBe(0);
		expect(sentCount("status.getStatus")).toBe(2);
	});

	it("config failure and twice-superseded replacement-link hydration preserve recovery", async () => {
		// Given UNKNOWN persisted before the link changes.
		const { container } = render(LiveView);
		await exhaustStart(container);
		await reconnectAwaitingHydrate();
		reject("streaming.getConfig", "INTERNAL_ERROR");
		await settle();
		// When BOTH replacement-link status reads are superseded by real mixed lifecycle nudges.
		for (let read = 0; read < 2; read += 1) {
			await elapse(1_100);
			deliverStatus({
				stream_lifecycle: "starting",
				active_encode: null,
				engine_bitrate: null,
				preview_encoder_realized: null,
			});
			await settle();
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
				ssh: true,
			});
			await settle();
		}
		// Then neither independent config failure nor successful stale status means idle.
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(true);
		expect(getStreamingOptimismState()).toBe("starting");
		expect(getStatus()?.stream_lifecycle).toBe("starting");
		expect(getStatus()?.ssh).toBe(true);
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(sentCount("status.getStatus")).toBe(4);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("a drop during the watchdog read publishes unknown without automatic Stop", async () => {
		// Given acknowledged Start and the first real watchdog read in flight.
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true });
		await elapse(90_000);
		// When the socket rejects the outstanding read on replacement.
		dropLink();
		await settle();
		// Then this current attempt owns an actionable UNKNOWN across the outage.
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(true);
		expect(band(container)).not.toBeNull();
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(sentCount("status.getStatus")).toBe(1);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("true mixed nudges settle Start rather than manufacturing or doubling a recovery Stop", async () => {
		// Given acknowledged Start and its current bounded read in flight.
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true });
		await elapse(90_000);
		// When current positive streaming facts supersede the read (including same-value nudges).
		deliverStatus({ ...F8_MIXED_FALSE, is_streaming: true });
		await settle();
		deliverStatus({ ...F8_MIXED_FALSE, is_streaming: true });
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		// Then positive push evidence ends the current action, so no exhaustion record is warranted.
		expect(getStreamingOptimismState()).toBe("idle");
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(false);
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual([
			{ label: "Stop Stream", disabled: false },
		]);
		expect(sentCount("status.getStatus")).toBe(1);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it.each([390, 1280])(
		"recovery Stop retains phone/desktop and RTL actionable markup at %spx",
		async (width) => {
			// Given either viewport contract and RTL direction (jsdom does not prove geometry).
			const previousWidth = window.innerWidth;
			const previousDirection = document.documentElement.dir;
			Object.defineProperty(window, "innerWidth", { value: width });
			document.documentElement.dir = "rtl";
			try {
				const { container } = render(LiveView);
				// When Start exhausts its real bounded reads.
				await exhaustStart(container);
				// Then one enabled Stop remains in the normal scrollable content with responsive touch markup.
				const stop = button(container, "Stop Stream");
				expect(stop.disabled).toBe(false);
				expect(stop.classList.contains("min-h-[44px]")).toBe(true);
				expect(stop.classList.contains("w-full")).toBe(true);
				expect(stop.classList.contains("sm:w-auto")).toBe(true);
				expect(stop.closest('[data-testid="unconfirmed-stream-band"]')).toBe(
					band(container),
				);
				expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
				const status = getByTestId(container, "live-stop-status");
				expect(status.getAttribute("aria-live")).toBe("polite");
				expect(status.textContent?.trim()).toBe("Stream state not confirmed");
				expect(band(container)?.hasAttribute("aria-live")).toBe(false);
				expect(sentCount("streaming.stop")).toBe(0);
			} finally {
				Object.defineProperty(window, "innerWidth", { value: previousWidth });
				document.documentElement.dir = previousDirection;
			}
		},
	);

	it("the real NavigationRenderer retains exhausted Start recovery after leaving and returning", async () => {
		// Given the real destination renderer, real socket and an exhausted Start.
		publishNavigation({ live: { component: LiveView } });
		const { container } = render(NavigationRenderer);
		await exhaustStart(container);
		// When navigation replaces Live with another destination, then returns without settlement.
		publishNavigation({ network: { component: Noop } });
		flushSync();
		await elapse(1_000);
		expect(controls(container)).toEqual([]);
		deliverStatus({ stream_lifecycle: "starting", ssh: false });
		await settle();
		publishNavigation({ live: { component: LiveView } });
		flushSync();
		await elapse(1_000);
		// Then the app-wide record still owns one enabled Stop in the remounted real cockpit.
		expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(true);
		expect(band(container)).not.toBeNull();
		expect(controls(container)).toEqual(F8_RECOVERY_CONTROLS);
		expect(sentCount("status.getStatus")).toBe(2);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it.each([false, true])(
		"stream facts settle exhausted Start while actually navigated away %s",
		async (streaming) => {
			// Given the real destination replacement after Start recovery became UNKNOWN.
			publishNavigation({ live: { component: LiveView } });
			const { container } = render(NavigationRenderer);
			await exhaustStart(container);
			publishNavigation({ network: { component: Noop } });
			flushSync();
			await elapse(1_000);
			expect(controls(container)).toEqual([]);
			// When an admitted current-link positive delivery reaches subscriptions while Live is absent.
			deliverStatus({
				is_streaming: streaming,
				stream_lifecycle: streaming ? "streaming" : "idle",
			});
			await settle();
			// Then ownership settles immediately, and navigation back cannot resurrect UNKNOWN.
			expect(startRecoveryUnknown(getStreamingAttemptGeneration())).toBe(false);
			expect(getStreamingOptimismState()).toBe("idle");
			publishNavigation({ live: { component: LiveView } });
			flushSync();
			await elapse(1_000);
			expect(band(container)).toBeNull();
			expect(controls(container)).toEqual([
				{ label: streaming ? "Stop Stream" : "Start Stream", disabled: false },
			]);
			expect(sentCount("streaming.stop")).toBe(0);
			expect(sentCount("status.getStatus")).toBe(2);
		},
	);
});

describe("F7 independent stream evidence and field freshness", () => {
	it("a stream-superseded idle pull cannot perform implicit live-field clears", async () => {
		// Given live telemetry preceding a read that an actual stream push supersedes.
		const real = await vi.importActual<
			typeof import("../lib/rpc/subscriptions.svelte")
		>("../lib/rpc/subscriptions.svelte");
		const telemetry = { links: [], measured_bps: 0, lastReadMs: Date.now() };
		deliverStatus({
			is_streaming: true,
			stream_lifecycle: "streaming",
			linkTelemetry: telemetry,
		});
		const pending = pullStatusEvidence();
		deliverStatus({ stream_lifecycle: "stopping" });
		await settle();
		// When an old idle reply arrives, its SSH field still hydrates, not its clears.
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
			ssh: true,
		});
		await settle();
		expect(getStatus()?.ssh).toBe(true);
		expect(getStatus()?.stream_lifecycle).toBe("stopping");
		expect(getStatus()?.is_streaming).toBe(true);
		expect(real.getLinkTelemetry()).toEqual(telemetry);
		reject("status.getStatus", "INTERNAL_ERROR");
		await expect(pending).rejects.toBeInstanceOf(Error);
		expect(sentCount("status.getStatus")).toBe(2);
		expect(sentCount("streaming.stop")).toBe(0);
	});
	it("a buffered old-link answer cannot merge unrelated fields on the replacement link", async () => {
		// Given a successful actual-client answer held before a link replacement.
		const pending = pullStatusEvidence();
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
			ssh: true,
		});
		const buffered = await pending;
		if (buffered === undefined)
			throw new Error("read must land before the drop");
		await reconnectAwaitingHydrate();
		answer("streaming.getConfig", {});
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
			ssh: false,
		});
		await settle();
		// When the old receipt is ingested late, neither group has link authority.
		ingestPulledStatus(buffered.status, buffered.receipt);
		await settle();
		expect(getStatus()?.ssh).toBe(false);
		expect(getStatus()?.stream_lifecycle).toBe("idle");
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("a buffered answer preserves a newer unrelated push and hydrates disjoint fields", async () => {
		// Given an actual received answer held before a newer SSH push.
		const pending = pullStatusEvidence();
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
			ssh: true,
			wifi: F7_WIFI,
		});
		const buffered = await pending;
		if (buffered === undefined) throw new Error("read must be received");
		deliverStatus({ ssh: false });
		await settle();
		// When consumed later, receipt ordering protects SSH without losing Wi-Fi.
		ingestPulledStatus(buffered.status, buffered.receipt);
		await settle();
		expect(getStatus()?.ssh).toBe(false);
		expect(getStatus()?.wifi).toEqual(F7_WIFI);
		expect(sentCount("status.getStatus")).toBe(1);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("a pulled Stop cannot clear newer telemetry through the derived stop edge", async () => {
		// Given a live stream and a status read interrupted by newer telemetry.
		const real = await vi.importActual<
			typeof import("../lib/rpc/subscriptions.svelte")
		>("../lib/rpc/subscriptions.svelte");
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		const pending = pullStatusEvidence();
		const telemetry = { links: [], measured_bps: 0, lastReadMs: Date.now() };
		deliverStatus({ linkTelemetry: telemetry });
		await settle();
		// When the admissible stream answer triggers implicit telemetry retraction.
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		const result = await pending;
		if (result === undefined)
			throw new Error("telemetry cannot supersede stream facts");
		ingestPulledStatus(result.status, result.receipt);
		await settle();
		expect(real.getLinkTelemetry()).toEqual(telemetry);
		expect(getStatus()?.stream_lifecycle).toBe("idle");
		expect(sentCount("status.getStatus")).toBe(1);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it.each([
		[true, "streaming", [{ label: "Stop Stream", disabled: false }]],
		[false, "idle", [{ label: "Start Stream", disabled: false }]],
	] as const)(
		"unrelated telemetry must not eat positive Start evidence %s",
		async (streaming, lifecycle, expectedControls) => {
			// Given an acknowledged Start whose confirming push is missing.
			const { container } = render(LiveView);
			await fireEvent.click(button(container, "Start Stream"));
			await settle();
			answer("streaming.start", { success: true });
			await settle();
			await elapse(90_000);
			expect(outstanding("status.getStatus")).toHaveLength(1);
			// When telemetry arrives while the watchdog's real read is in flight.
			await elapse(1_100);
			deliverStatus({ linkTelemetry: null, bond_mapping: null });
			await settle();
			answer("status.getStatus", {
				is_streaming: streaming,
				stream_lifecycle: lifecycle,
			});
			await settle();
			if (outstanding("status.getStatus").length > 0) {
				await elapse(1_100);
				deliverStatus({ linkTelemetry: null, bond_mapping: null });
				await settle();
				answer("status.getStatus", {
					is_streaming: streaming,
					stream_lifecycle: lifecycle,
				});
				await settle();
			}
			// Then one successful read reconciles; no replacement or automatic Stop.
			expect(getStreamingOptimismState()).toBe("idle");
			expect(getStatus()?.stream_lifecycle).toBe(lifecycle);
			expect(getOperationPhase(KEY)).toBe("idle");
			expect(band(container)).toBeNull();
			expect(controls(container)).toEqual(expectedControls);
			expect(sentCount("status.getStatus")).toBe(1);
			await elapse(180_000);
			expect(controls(container)).toEqual(expectedControls);
			expect(FakeWebSocket.log.map((r) => r.path)).toEqual([
				"streaming.start",
				"status.getStatus",
			]);
		},
	);

	it.each([
		{ linkTelemetry: null, bond_mapping: null },
		{ wifi: {}, modems: {} },
	])(
		"disjoint partial pushes cannot discard SSH hydration %j",
		async (push) => {
			// Given no stream claim, SSH false, and a full reconnect read in flight.
			const { container } = render(LiveView);
			deliverStatus({ ssh: false });
			await reconnectAwaitingHydrate();
			answer("streaming.getConfig", {});
			await settle();
			await elapse(1_100);
			deliverStatus(push);
			await settle();
			// When a successful read supplies an unchanged-by-push field.
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
				ssh: true,
			});
			await settle();
			// Then the supplied value is not lost to disjoint activity.
			expect(getStatus()?.ssh).toBe(true);
			expect(getStatus()?.stream_lifecycle).toBe("idle");
			expect(getOperationPhase(KEY)).toBe("idle");
			expect(band(container)).toBeNull();
			expect(controls(container)).toEqual([
				{ label: "Start Stream", disabled: false },
			]);
			expect(sentCount("status.getStatus")).toBe(1);
			expect(sentCount("streaming.stop")).toBe(0);
		},
	);

	it.each([
		[
			"mixed stream fact",
			{ linkTelemetry: null, stream_lifecycle: "stopping" },
		],
		["unknown field fails closed", { future_stream_fact: "stopping" }],
	] as const)(
		"%s supersedes stream facts but retains unrelated fields",
		async (_, push) => {
			// Given a pending operator Stop and a genuinely post-claim read.
			const { container } = render(LiveView);
			deliverStatus({
				is_streaming: false,
				stream_lifecycle: "stop_failed",
				ssh: false,
			});
			await stopUnconfirmedStream(container);
			await settle();
			deliverStatus({ stream_lifecycle: "stopping" });
			const pulled = pullStatusEvidence().then((answer) => {
				if (answer !== undefined)
					ingestPulledStatus(answer.status, answer.receipt);
				return answer;
			});
			await settle();
			// When BOTH reads are superseded for stream facts, not SSH/Wi-Fi/modems.
			deliverStatus(push);
			await settle();
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
				ssh: true,
				wifi: F7_WIFI,
				modems: F7_MODEMS,
			});
			await settle();
			expect(getStatus()?.ssh).toBe(true);
			expect(getStatus()?.wifi).toEqual(F7_WIFI);
			expect(getStatus()?.modems).toEqual(F7_MODEMS);
			expect(getStatus()?.stream_lifecycle).toBe("stopping");
			expect(getOperationPhase(KEY)).toBe("pending");
			expect(band(container)).not.toBeNull();
			expect(controls(container)).toEqual(STOPPING_AND_START);
			expect(outstanding("status.getStatus")).toHaveLength(1);
			deliverStatus({ stream_lifecycle: "stopping", wifi: {} });
			await settle();
			answer("status.getStatus", {
				is_streaming: true,
				stream_lifecycle: "streaming",
				ssh: true,
				wifi: F7_WIFI,
				modems: F7_MODEMS,
			});
			await settle();
			expect(await pulled).toBeUndefined();
			expect(getStatus()?.is_streaming).toBe(false);
			expect(getStatus()?.stream_lifecycle).toBe("stopping");
			expect(getStatus()?.ssh).toBe(true);
			expect(getStatus()?.wifi).toEqual({});
			expect(getStatus()?.modems).toEqual(F7_MODEMS);
			expect(getOperationPhase(KEY)).toBe("pending");
			expect(sentCount("status.getStatus")).toBe(2);
			expect(sentCount("streaming.stop")).toBe(1);
			if ("future_stream_fact" in push) {
				expect(
					Object.entries(getStatus() ?? {}).find(
						([k]) => k === "future_stream_fact",
					),
				).toEqual(["future_stream_fact", "stopping"]);
			}
			answer("streaming.stop", STOP_FAILED_REPLY);
			await settle();
			expect(getOperationPhase(KEY)).toBe("failed");
			expect(band(container)?.textContent).toContain(FAILED);
		},
	);

	it.each([
		["ssh", false, true, "before dispatch"],
		["ssh", false, true, "after dispatch"],
		["ssh", false, true, "after answer"],
		["wifi", {}, F7_WIFI, "before dispatch"],
		["wifi", {}, F7_WIFI, "after dispatch"],
		["wifi", {}, F7_WIFI, "after answer"],
		["modems", {}, F7_MODEMS, "before dispatch"],
		["modems", {}, F7_MODEMS, "after dispatch"],
		["modems", {}, F7_MODEMS, "after answer"],
	] as const)(
		"%s push %s -> %s (%s) preserves per-field order",
		async (field, pushed, read, order) => {
			// Given an unrelated field update on either side of a real read.
			render(LiveView);
			if (order === "before dispatch") deliverStatus({ [field]: pushed });
			const pulled = pullStatusEvidence();
			await settle();
			if (order === "after dispatch") deliverStatus({ [field]: pushed });
			await settle();
			// When the full answer is ingested through its actual dispatch/receipt.
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
				[field]: read,
			});
			const result = await pulled;
			if (result === undefined)
				throw new Error("unrelated push must not supersede stream evidence");
			ingestPulledStatus(result.status, result.receipt);
			await settle();
			if (order === "after answer") deliverStatus({ [field]: pushed });
			await settle();
			// Then only a pre-dispatch push is replaced by this snapshot.
			expect(getStatus()?.[field]).toEqual(
				order === "before dispatch" ? read : pushed,
			);
			expect(getStatus()?.stream_lifecycle).toBe("idle");
			expect(sentCount("status.getStatus")).toBe(1);
			expect(sentCount("streaming.stop")).toBe(0);
		},
	);

	it("overlapping pulls keep later fields and still merge disjoint older fields", async () => {
		// Given two actual outstanding reads, with a partial push between them.
		render(LiveView);
		const older = pullStatusEvidence();
		await settle();
		deliverStatus({ linkTelemetry: null });
		const newer = pullStatusEvidence();
		await settle();
		// When the later-dispatched answer lands first, the older one is stream-stale.
		answer(
			"status.getStatus",
			{ is_streaming: false, stream_lifecycle: "idle", wifi: F7_WIFI },
			"newest",
		);
		const latest = await newer;
		if (latest === undefined) throw new Error("later read must be current");
		ingestPulledStatus(latest.status, latest.receipt);
		await settle();
		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "streaming",
			ssh: true,
			wifi: {},
		});
		await settle();
		expect(getStatus()?.ssh).toBe(true);
		expect(getStatus()?.wifi).toEqual(F7_WIFI);
		expect(getStatus()?.stream_lifecycle).toBe("idle");
		// A replacement, not a third read for this cycle; failed read grants nothing.
		reject("status.getStatus", "INTERNAL_ERROR");
		await expect(older).rejects.toBeInstanceOf(Error);
		expect(sentCount("status.getStatus")).toBe(3);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("resetState keeps field ordering and a link replacement rejects the old pull", async () => {
		// Given an in-flight read, then a store reset and a newer SSH push.
		const pulled = pullStatusEvidence();
		await settle();
		resetState();
		deliverStatus({ ssh: false });
		// When the snapshot arrives on the same link.
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
			ssh: true,
			modems: F7_MODEMS,
		});
		const result = await pulled;
		if (result === undefined)
			throw new Error("disjoint push is not stream supersession");
		ingestPulledStatus(result.status, result.receipt);
		await settle();
		expect(getStatus()?.ssh).toBe(false);
		expect(getStatus()?.modems).toEqual(F7_MODEMS);
		// The next read cannot carry that authority across a replacement link.
		const dropped = pullStatusEvidence();
		const rejection = expect(dropped).rejects.toBeInstanceOf(Error);
		dropLink();
		await settle();
		await rejection;
		await restoreLink();
		answer("auth.login", { success: true });
		await settle();
		answer("streaming.getConfig", {});
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
			ssh: true,
		});
		await settle();
		expect(getStatus()?.ssh).toBe(true);
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("lost Start and Stop replies reconcile only from the next link's stream evidence", async () => {
		// Given a lost Start, then an affirmative Stop whose reply is also lost.
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		await reconnectAwaitingHydrate();
		answer("streaming.getConfig", {});
		deliverStatus({ is_streaming: false, stream_lifecycle: "reconciling" });
		await settle();
		expect(getStreamingOptimismState()).toBe("idle");
		expect(controls(container)).toEqual(STOP_AND_START);
		await stopUnconfirmedStream(container);
		await settle();
		deliverStatus({ stream_lifecycle: "stopping" });
		await reconnectAwaitingHydrate();
		answer("streaming.getConfig", {});
		await settle();
		// When unrelated telemetry interrupts the new link's post-claim hydrate.
		deliverStatus({ linkTelemetry: null, bond_mapping: null, ssh: false });
		await settle();
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(band(container)).not.toBeNull();
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
			wifi: F7_WIFI,
		});
		await settle();
		// Then positive stream evidence clears only the unresolved claims.
		expect(getStreamingOptimismState()).toBe("idle");
		expect(getStatus()?.stream_lifecycle).toBe("idle");
		expect(getStatus()?.ssh).toBe(false);
		expect(getStatus()?.wifi).toEqual(F7_WIFI);
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual([
			{ label: "Start Stream", disabled: false },
		]);
		expect(sentCount("streaming.start")).toBe(1);
		expect(sentCount("streaming.stop")).toBe(1);
		expect(sentCount("status.getStatus")).toBe(2);
	});
});

/**
 * stop_failed -> the operator's Stop -> `stopping` -> the first request is
 * still awaited when the shared 15 s valve lapses -> the operator retries.
 * Returns both requests, oldest first, both still awaited.
 */
async function retryWhileTheFirstStopIsAwaited(
	container: HTMLElement,
): Promise<readonly [SentRequest, SentRequest]> {
	deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
	expect(controls(container)).toEqual(STOP_AND_START);

	await stopUnconfirmedStream(container);
	await settle();
	deliverStatus({ stream_lifecycle: "stopping" });
	expect(controls(container)).toEqual(STOPPING_AND_START);

	await elapse(16_000);
	flushSync();
	expect(getOperationPhase(KEY)).toBe("timed_out");
	expect(band(container)?.textContent).toContain(NOT_CONFIRMED);
	expect(controls(container)).toEqual(STOP_AND_START);

	await stopUnconfirmedStream(container);
	await settle();
	const [first, retry] = outstanding("streaming.stop");
	expect(sentCount("streaming.stop")).toBe(2);
	if (first === undefined || retry === undefined)
		throw new Error("both Stop requests must still be awaited");
	expect(first.id).not.toBe(retry.id);
	expect(getOperationPhase(KEY)).toBe("pending");
	return [first, retry];
}

describe("F4 C4-2: every Stop reply settles only its own claim", () => {
	it("an older acknowledgement cannot erase the newer Stop before it is lost", async () => {
		const { container } = render(LiveView);
		const [, retry] = await retryWhileTheFirstStopIsAwaited(container);

		// The FIRST request's delayed acknowledgement, by its own request id.
		answer("streaming.stop", { result: "stopped", success: true }, "oldest");
		await settle();
		expect(outstanding("streaming.stop").map((r) => r.id)).toEqual([retry.id]);
		expect(getOperationPhase(KEY)).toBe("pending");

		// The socket resets while the retry is unresolved.
		dropLink();
		await settle();
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(getStatus()?.stream_lifecycle).toBe("stopping");
		expect(band(container)?.textContent).toContain(FAILED);
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(header(container)).not.toContain("Not streaming");
		expect(sentCount("streaming.stop")).toBe(2);

		// Only the device's idle commit on the NEW link settles it.
		await restoreLink();
		answer("auth.login", { success: true });
		await settle();
		answer("streaming.getConfig", {});
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(band(container)).toBeNull();
		expect(header(container)).toContain("Not streaming");
		expect(controls(container)).toEqual([
			{ label: "Start Stream", disabled: false },
		]);
		expect(sentCount("streaming.stop")).toBe(2);
	});

	it("an older acknowledgement after the newer Stop failed does not settle it", async () => {
		const { container } = render(LiveView);
		await retryWhileTheFirstStopIsAwaited(container);

		answer(
			"streaming.stop",
			{ result: "stop_failed", reason: "stop_timeout", success: false },
			"newest",
		);
		await settle();
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(band(container)?.textContent).toContain(FAILED);

		answer("streaming.stop", { result: "stopped", success: true }, "oldest");
		await settle();
		expect(outstanding("streaming.stop")).toEqual([]);
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(band(container)?.textContent).toContain(FAILED);
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(header(container)).not.toContain("Not streaming");
		expect(sentCount("streaming.stop")).toBe(2);
	});

	it("the newer Stop's own acknowledgement still ends its claim", async () => {
		const { container } = render(LiveView);
		await retryWhileTheFirstStopIsAwaited(container);

		answer("streaming.stop", { result: "stopped", success: true }, "oldest");
		answer("streaming.stop", { result: "stopped", success: true }, "newest");
		await settle();
		// Acknowledged, not yet confirmed: the pending Stop keeps its spinner
		// while the device still says `stopping`.
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(controls(container)).toEqual(STOPPING_AND_START);

		// No lifecycle follows: the valve lapses and the acknowledged claim is
		// over, so nothing keeps the band (FIX-16-FRONT3, D207).
		await elapse(16_000);
		flushSync();
		expect(getOperationPhase(KEY)).toBe("timed_out");
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual([
			{ label: "Start Stream", disabled: true },
		]);
		expect(sentCount("streaming.stop")).toBe(2);
	});
});

/**
 * The link drops and comes back; re-authentication succeeds and both safety
 * hydrate requests are still awaited.
 */
async function reconnectAwaitingHydrate(): Promise<void> {
	dropLink();
	await settle();
	await restoreLink();
	answer("auth.login", { success: true });
	await settle();
	expect(outstanding("streaming.getConfig")).toHaveLength(1);
	expect(outstanding("status.getStatus")).toHaveLength(1);
}

const STOP_FAILED_REPLY = {
	result: "stop_failed",
	reason: "stop_timeout",
	success: false,
};
const START_ONLY = [{ label: "Start Stream", disabled: false }];

describe("F5 F4-R1: a status answer is evidence at its own receipt", () => {
	it("a hydrate status received before the claim cannot settle it after a delayed config", async () => {
		const { container } = render(LiveView);
		await reconnectAwaitingHydrate();
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		expect(controls(container)).toEqual(STOP_AND_START);

		await stopUnconfirmedStream(container);
		await settle();
		deliverStatus({ stream_lifecycle: "stopping" });
		answer("streaming.getConfig", {});
		await settle();
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(getStatus()?.stream_lifecycle).toBe("stopping");
		expect(band(container)).not.toBeNull();
		expect(controls(container)).toEqual(STOPPING_AND_START);
		expect(outstanding("streaming.stop")).toHaveLength(1);

		answer("streaming.stop", STOP_FAILED_REPLY);
		await settle();
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(band(container)?.textContent).toContain(FAILED);
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(header(container)).not.toContain("Not streaming");
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("retiring an outstanding Stop claim after handback never confirms it", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		const log = recordOperationPhases(KEY);
		await stopUnconfirmedStream(container);
		await settle();
		expect(getOperationPhase(KEY)).toBe("pending");
		deliverStatus({ stop_restart_required: true });
		await settle();
		expect(getByTestId(container, "live-stop-status").textContent).toBe(
			en.live.stopRestartRequired,
		);
		deliverStatus({
			stop_restart_required: true,
			stop_restart_recovered: true,
		});
		await settle();
		deliverStatus({ stream_lifecycle: "idle" });
		deliverStatus({ is_streaming: false });
		await settle();
		deliverStatus({
			stop_restart_required: false,
			stop_restart_recovered: true,
		});
		await settle();
		expect(log.phases).not.toContain("confirmed");
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(controls(container)).toEqual(START_ONLY);
		expect(sentCount("streaming.start")).toBe(0);
		expect(sentCount("streaming.stop")).toBe(1);
		log.stop();
	});

	it("full older-backend hydration retracts a retained restart warning", async () => {
		const { container } = render(LiveView);
		deliverStatus({
			is_streaming: false,
			stream_lifecycle: "stop_failed",
			stop_restart_required: true,
		});
		await settle();
		await reconnectAwaitingHydrate();
		answer("streaming.getConfig", {});
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(queryByTestId(container, "stop-restart-required")).toBeNull();
		expect(controls(container)).toEqual(START_ONLY);
		expect(sentCount("streaming.start")).toBe(0);
	});

	it.each(["retained", "reloaded before Idle", "reloaded after Idle"] as const)(
		"admission handback without quarantine shows Start and a historical failure (%s)",
		async (tab) => {
			let view = render(LiveView);
			deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			await settle();
			deliverStatus({ stream_lifecycle: "stop_failed" });
			await settle();
			if (tab === "reloaded before Idle") {
				view.unmount();
				view = render(LiveView);
				await settle();
			}
			deliverStatus({
				stop_restart_recovered: true,
				stop_outcome_id: "earlier-stop",
			});
			await settle();
			deliverStatus({ stream_lifecycle: "idle" });
			deliverStatus({ is_streaming: false });
			await settle();
			if (tab === "reloaded after Idle") {
				view.unmount();
				view = render(LiveView);
				await settle();
			}
			expect(
				getByTestId(view.container, "stop-not-confirmed").textContent,
			).toContain("Stop not confirmed");
			expect(controls(view.container)).toEqual(START_ONLY);
			expect(sentCount("streaming.start")).toBe(0);

			await fireEvent.click(button(view.container, "Start Stream"));
			await settle();
			expect(sentCount("streaming.start")).toBe(1);
			expect(outstanding("streaming.start")).toHaveLength(1);
			deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
			await settle();
			expect(band(view.container)).not.toBeNull();
			expect(controls(view.container)).toEqual(STOP_AND_START);
			const phases = recordOperationPhases(KEY);
			await stopUnconfirmedStream(view.container);
			await settle();
			expect(getOperationPhase(KEY)).toBe("pending");
			deliverStatus({ stream_lifecycle: "stopping" });
			deliverStatus({
				stop_restart_recovered: true,
				stop_outcome_id: "earlier-stop",
			});
			await settle();
			deliverStatus({ stream_lifecycle: "idle", is_streaming: false });
			await settle();
			expect(getOperationPhase(KEY)).toBe("confirmed");
			answer("streaming.stop", { success: true, result: "stopped" });
			await settle();
			expect(phases.phases).not.toContain("failed");
			expect(sentCount("streaming.stop")).toBe(1);
			expect(controls(view.container)).toEqual(START_ONLY);
			phases.stop();
		},
	);

	it("the held announcement describes waiting, not a mandatory restart", async () => {
		const { container } = render(LiveView);
		deliverStatus({
			is_streaming: false,
			stream_lifecycle: "stop_failed",
			stop_restart_required: true,
		});
		await settle();
		const copy =
			"Stop not confirmed. You can start another stream when the streaming service is idle.";
		expect(
			getByTestId(container, "stop-restart-required").textContent?.trim(),
		).toBe(copy);
		expect(getByTestId(container, "live-stop-status").textContent?.trim()).toBe(
			copy,
		);
		expect(controls(container)).toEqual([]);
	});

	it("the status answer applies at its own receipt and never over a newer push", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		await reconnectAwaitingHydrate();
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		// Applied while the config reply is still awaited.
		expect(outstanding("streaming.getConfig")).toHaveLength(1);
		expect(getStatus()?.stream_lifecycle).toBe("idle");
		expect(band(container)).toBeNull();
		expect(header(container)).toContain("Not streaming");

		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		answer("streaming.getConfig", {});
		await settle();
		expect(getStatus()?.stream_lifecycle).toBe("stop_failed");
		expect(band(container)).not.toBeNull();
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(header(container)).not.toContain("Not streaming");
		expect(sentCount("streaming.stop")).toBe(0);
	});

	it("a config answered first holds nothing back, and a status answered after the claim confirms it once", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		const restored = getRestoredSessions();
		await reconnectAwaitingHydrate();
		answer("streaming.getConfig", {});
		await settle();
		expect(outstanding("status.getStatus")).toHaveLength(1);
		expect(getStatus()?.stream_lifecycle).toBe("stop_failed");

		const log = recordOperationPhases(KEY);
		await stopUnconfirmedStream(container);
		await settle();
		deliverStatus({ stream_lifecycle: "stopping" });
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		// F6 contract correction: the first request preceded the claim. Only the
		// bounded replacement read, SENT after it, can confirm this Stop.
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(getStatus()?.stream_lifecycle).toBe("stopping");
		expect(controls(container)).toEqual(STOPPING_AND_START);
		expect(outstanding("status.getStatus")).toHaveLength(1);
		const [fresh] = outstanding("status.getStatus");
		const [stop] = outstanding("streaming.stop");
		if (fresh === undefined || stop === undefined)
			throw new Error("requests missing");
		expect(
			FakeWebSocket.log.findIndex((r) => r.id === fresh.id),
		).toBeGreaterThan(FakeWebSocket.log.findIndex((r) => r.id === stop.id));
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(getRestoredSessions()).toBe(restored + 1);
		expect(getOperationPhase(KEY)).toBe("confirmed");
		expect(band(container)).toBeNull();
		expect(header(container)).toContain("Not streaming");
		expect(controls(container)).toEqual(START_ONLY);

		answer("streaming.stop", { result: "stopped", success: true });
		await settle();
		expect(log.phases).toEqual(["idle", "pending", "confirmed"]);
		log.stop();
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("after a pre-claim answer, an idle pushed after the claim still confirms exactly once", async () => {
		const { container } = render(LiveView);
		await reconnectAwaitingHydrate();
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		const log = recordOperationPhases(KEY);
		await stopUnconfirmedStream(container);
		await settle();
		deliverStatus({ stream_lifecycle: "stopping" });
		answer("streaming.getConfig", {});
		await settle();
		expect(getOperationPhase(KEY)).toBe("pending");

		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		expect(getOperationPhase(KEY)).toBe("confirmed");
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual(START_ONLY);
		answer("streaming.stop", { result: "stopped", success: true });
		await settle();
		expect(log.phases).toEqual(["idle", "pending", "confirmed"]);
		log.stop();
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("a failed status answer settles nothing while the config and the restoration still land", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		const restored = getRestoredSessions();
		await reconnectAwaitingHydrate();
		await stopUnconfirmedStream(container);
		await settle();
		reject("status.getStatus", "INTERNAL_ERROR");
		answer("streaming.getConfig", {});
		await settle();
		expect(getRestoredSessions()).toBe(restored + 1);
		expect(getStatus()?.stream_lifecycle).toBe("stop_failed");
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(band(container)).not.toBeNull();

		answer("streaming.stop", STOP_FAILED_REPLY);
		await settle();
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(band(container)?.textContent).toContain(FAILED);
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(sentCount("streaming.stop")).toBe(1);
	});
});

/**
 * The carrier contract on its own: a consumer that HOLDS a pulled answer and
 * ingests it later (the F4-R1 shape, independent of the reconnect hydrate).
 */
describe("F5 F4-R1: a pulled answer keeps the moment it was received", () => {
	it("an answer consumed late cannot overwrite a newer push nor settle a later claim", async () => {
		const { container } = render(LiveView);
		const late = receivePulledStatus({
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		await stopUnconfirmedStream(container);
		await settle();
		deliverStatus({ stream_lifecycle: "stopping" });

		ingestPulledStatus(late.status, late.receipt);
		await settle();
		expect(getStatus()?.stream_lifecycle).toBe("stopping");
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(controls(container)).toEqual(STOPPING_AND_START);
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("an answer received before the claim is not evidence after it, however late it is consumed", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		const late = receivePulledStatus({
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await stopUnconfirmedStream(container);
		await settle();

		ingestPulledStatus(late.status, late.receipt);
		await settle();
		// The newest device answer is held, but it predates the press.
		expect(getStatus()?.stream_lifecycle).toBe("idle");
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(band(container)).not.toBeNull();

		answer("streaming.stop", STOP_FAILED_REPLY);
		await settle();
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(band(container)?.textContent).toContain(FAILED);
		expect(sentCount("streaming.stop")).toBe(1);
	});
});

const usbUpdate = {
	usb_devices: { status: "ok", board: "generic", nodes: [] },
	usb_events: [
		{ seq: 1, at: 1000, reason: "left", kind: "capture", socketName: "USB 1" },
	],
} satisfies StatusResponse;

it("a USB push preserves both stream facts from an in-flight read", async () => {
	const pending = pullStatusEvidence(undefined, { retryOnSupersession: false });
	expect(outstanding("status.getStatus")).toHaveLength(1);
	deliverStatus(usbUpdate);
	const live = { is_streaming: true, stream_lifecycle: "streaming" };
	answer("status.getStatus", { ...live, usb_events: [] });
	const reply = await pending;
	if (reply) ingestPulledStatus(reply.status, reply.receipt);
	expect(getStatus()).toMatchObject({ ...live, ...usbUpdate });
});

it("a replacement socket without USB drops the old tree until a fresh push", async () => {
	deliverStatus(usbUpdate);
	deliverStatus({ audio_off_active: true });
	expect(getStatus()).toMatchObject(usbUpdate);
	await reconnectAwaitingHydrate();
	answer("streaming.getConfig", {});
	answer("status.getStatus", { is_streaming: false, stream_lifecycle: "idle" });
	await settle();
	expect(getStatus(true)?.stream_lifecycle).toBe("idle");
	expect(getStatus()?.usb_devices).toBeUndefined();
	expect(getStatus()?.usb_events).toBeUndefined();
	const fresh = {
		usb_devices: { status: "unavailable", board: "generic", nodes: [] },
		usb_events: [],
	} satisfies StatusResponse;
	deliverStatus(fresh);
	expect(getStatus()).toMatchObject(fresh);
});

/** The stop watchdog's pull is consumed in receipt order with the pushes. */
describe("F5 sweep: the stop watchdog's pull keeps receipt order", () => {
	async function stopUntilTheWatchdogPulls(
		container: HTMLElement,
	): Promise<void> {
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await endLiveStream(container);
		await settle();
		expect(sentCount("streaming.stop")).toBe(1);
		await elapse(15_000);
		flushSync();
		expect(outstanding("status.getStatus")).toHaveLength(1);
	}

	it("one idle watchdog reply settles Stop despite USB updates", async () => {
		const { container } = render(LiveView);
		await stopUntilTheWatchdogPulls(container);
		const idle = { is_streaming: false, stream_lifecycle: "idle" };
		deliverStatus(usbUpdate);
		answer("status.getStatus", idle);
		await settle();
		// Exercise exhaustion too if USB incorrectly triggered a replacement read.
		if (outstanding("status.getStatus").length) {
			deliverStatus({ ...usbUpdate, usb_events: [] });
			answer("status.getStatus", idle);
			await settle();
		}
		expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();
		expect(getStatus()).toMatchObject({ ...idle, ...usbUpdate });
		expect(getStreamingOptimismState()).toBe("idle");
		expect(header(container)).toContain("Not streaming");
		expect(sentCount("status.getStatus")).toBe(1);
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("a pull answered after a newer push is the newer answer", async () => {
		const { container } = render(LiveView);
		await stopUntilTheWatchdogPulls(container);
		deliverStatus({ is_streaming: true, stream_lifecycle: "stopping" });
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		// Preserve the recovery expectation, but require a fresh dispatch AFTER
		// the observation rather than certify the superseded read as newer.
		expect(getStatus()?.stream_lifecycle).toBe("stopping");
		expect(outstanding("status.getStatus")).toHaveLength(1);
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(getStatus()?.stream_lifecycle).toBe("idle");
		expect(header(container)).toContain("Not streaming");
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("a push after the pull's answer wins over it", async () => {
		const { container } = render(LiveView);
		await stopUntilTheWatchdogPulls(container);
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		await settle();
		expect(getStatus()?.stream_lifecycle).toBe("stop_failed");
		expect(band(container)).not.toBeNull();
		expect(header(container)).not.toContain("Not streaming");
		expect(sentCount("streaming.stop")).toBe(1);
	});
});

describe("F6 request causality and action lifetime over the real socket", () => {
	it.each([
		[true, true, true, "pending", 2],
		[true, true, false, "pending", 2],
		[true, false, true, "pending", 2],
		[true, false, false, "pending", 2],
		[false, true, true, "pending", 2],
		[false, true, false, "pending", 2],
		[false, false, true, "confirmed", 1],
		[false, false, false, "confirmed", 1],
	] as const)(
		"ordering matrix preclaim=%s push-first=%s config-first=%s",
		async (preclaim, pushFirst, configFirst, phase, reads) => {
			const { container } = render(LiveView);
			deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
			dropLink();
			await settle();
			await restoreLink();
			const log = recordOperationPhases(KEY);
			if (preclaim) {
				answer("auth.login", { success: true });
				await settle();
			}
			await stopUnconfirmedStream(container);
			await settle();
			if (!preclaim) {
				answer("auth.login", { success: true });
				await settle();
			}
			const [read] = outstanding("status.getStatus");
			const [stop] = outstanding("streaming.stop");
			if (read === undefined || stop === undefined)
				throw new Error("requests missing");
			const readIndex = FakeWebSocket.log.findIndex((r) => r.id === read.id);
			const stopIndex = FakeWebSocket.log.findIndex((r) => r.id === stop.id);
			if (preclaim) expect(readIndex).toBeLessThan(stopIndex);
			else expect(readIndex).toBeGreaterThan(stopIndex);
			if (configFirst) {
				answer("streaming.getConfig", {});
				await settle();
			}
			if (pushFirst) deliverStatus({ stream_lifecycle: "stopping" });
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
			});
			await settle();
			expect(getOperationPhase(KEY)).toBe(phase);
			expect(sentCount("status.getStatus")).toBe(reads);
			if (phase === "pending") {
				expect(band(container)).not.toBeNull();
				expect(controls(container)).toEqual(STOPPING_AND_START);
			} else {
				expect(band(container)).toBeNull();
				expect(controls(container)).toEqual(START_ONLY);
			}
			if (!pushFirst) deliverStatus({ stream_lifecycle: "stopping" });
			deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
			if (outstanding("status.getStatus").length)
				answer("status.getStatus", {
					is_streaming: false,
					stream_lifecycle: "idle",
				});
			if (!configFirst) answer("streaming.getConfig", {});
			await settle();
			answer("streaming.stop", { result: "stopped", success: true });
			await settle();
			expect(log.phases).toEqual(["idle", "pending", "confirmed"]);
			log.stop();
			expect(sentCount("streaming.stop")).toBe(1);
			expect(sentCount("status.getStatus")).toBe(reads);
			expect(getStatus()?.stream_lifecycle).toBe("idle");
			expect(controls(container)).toEqual(START_ONLY);
		},
	);

	it("a new Stop watchdog is not blocked or released by an older awaited cycle", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await endLiveStream(container);
		await settle();
		await elapse(15_000);
		expect(outstanding("status.getStatus")).toHaveLength(1);
		answer("streaming.stop", { result: "stopped", success: true });
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		await fireEvent.click(button(container, "Done"));
		await settle();
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true });
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await settle();
		await endLiveStream(container);
		await settle();
		await elapse(15_000);
		expect(outstanding("status.getStatus")).toHaveLength(2);
		answer(
			"status.getStatus",
			{ is_streaming: true, stream_lifecycle: "streaming" },
			"oldest",
		);
		await settle();
		expect(sentCount("streaming.stop")).toBe(2);
		expect(getStreamingOptimismState()).toBe("stopping");
		answer(
			"status.getStatus",
			{ is_streaming: false, stream_lifecycle: "idle" },
			"newest",
		);
		await settle();
		expect(getStreamingOptimismState()).toBe("idle");
		expect(sentCount("streaming.stop")).toBe(2);
	});

	it("a Stop settled during repull delay never reads or stops the next session", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await endLiveStream(container);
		await settle();
		await elapse(15_000);
		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "streaming",
		});
		await settle();
		expect(sentCount("streaming.stop")).toBe(2);
		answer("streaming.stop", { result: "stopped", success: true }, "oldest");
		answer("streaming.stop", { result: "stopped", success: true }, "newest");
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		await fireEvent.click(button(container, "Done"));
		await settle();
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true });
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await settle();
		await elapse(2_000);
		expect(sentCount("status.getStatus")).toBe(1);
		expect(sentCount("streaming.stop")).toBe(2);
		expect(controls(container)).toEqual([
			{ label: "Stop Stream", disabled: false },
		]);
	});

	for (const statusFails of [false, true]) {
		it(`restoration rereads real dialog details/settings/capabilities (status fails=${statusFails})`, async () => {
			deliverStatus({
				update_orchestrator: {
					schema: 1,
					phase: "idle",
					progress: null,
					failure_reason: null,
					cellular_override_id: null,
				},
			});
			render(UpdatesDialog, { open: true });
			await settle();
			const reads = [
				"system.getUpdateCapabilities",
				"system.getUpdateSettings",
				"system.getUpdateDetails",
			];
			for (const [path, value] of [
				[reads[0], CAPABLE],
				[reads[1], SETTINGS],
				[reads[2], deviceDetails()],
			] as const) {
				if (path === undefined) throw new Error("missing path");
				while (outstanding(path).length) answer(path, value);
			}
			await settle();
			const before = reads.map(sentCount);
			const restored = getRestoredSessions();
			await reconnectAwaitingHydrate();
			if (statusFails) reject("status.getStatus", "INTERNAL_ERROR");
			else
				answer("status.getStatus", {
					is_streaming: false,
					stream_lifecycle: "idle",
				});
			await settle();
			expect(getRestoredSessions()).toBe(restored);
			expect(reads.map(sentCount)).toEqual(before);
			answer("streaming.getConfig", {});
			await settle();
			expect(getRestoredSessions()).toBe(restored + 1);
			expect(reads.map(sentCount)).toEqual(before.map((n) => n + 1));
		});
	}

	it("a drop during the bounded reread never settles Stop and a new hydrate owns the next link", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		await reconnectAwaitingHydrate();
		answer("streaming.getConfig", {});
		await stopUnconfirmedStream(container);
		await settle();
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(sentCount("status.getStatus")).toBe(2);
		dropLink();
		await settle();
		expect(getOperationPhase(KEY)).toBe("failed");
		expect(band(container)?.textContent).toContain(FAILED);
		await restoreLink();
		answer("auth.login", { success: true });
		await settle();
		expect(sentCount("status.getStatus")).toBe(3);
		expect(outstanding("status.getStatus")).toHaveLength(1);
		answer("streaming.getConfig", {});
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(band(container)).toBeNull();
		expect(controls(container)).toEqual(START_ONLY);
		expect(sentCount("streaming.stop")).toBe(1);
	});

	for (const pushed of [false, true]) {
		it(`a preclaim request cannot swallow Stop failure (newer push=${pushed})`, async () => {
			const { container } = render(LiveView);
			deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
			await reconnectAwaitingHydrate();
			const [read] = outstanding("status.getStatus");
			answer("streaming.getConfig", {});
			await settle();
			await stopUnconfirmedStream(container);
			await settle();
			const [stop] = outstanding("streaming.stop");
			if (read === undefined || stop === undefined)
				throw new Error("requests missing");
			expect(FakeWebSocket.log.findIndex((r) => r.id === read.id)).toBeLessThan(
				FakeWebSocket.log.findIndex((r) => r.id === stop.id),
			);
			if (pushed) deliverStatus({ stream_lifecycle: "stopping" });
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
			});
			await settle();
			expect(getOperationPhase(KEY)).toBe("pending");
			expect(getStatus()?.stream_lifecycle).toBe(
				pushed ? "stopping" : "stop_failed",
			);
			expect(band(container)).not.toBeNull();
			expect(controls(container)).toEqual(STOPPING_AND_START);
			answer("streaming.stop", STOP_FAILED_REPLY);
			await settle();
			expect(getOperationPhase(KEY)).toBe("failed");
			expect(band(container)?.textContent).toContain(FAILED);
			expect(header(container)).not.toContain("Not streaming");
			expect(controls(container)).toEqual(STOP_AND_START);
			expect(sentCount("streaming.stop")).toBe(1);
		});
	}

	it("a twice-superseded hydrate issues only one fresh read and settles nothing", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: false, stream_lifecycle: "stop_failed" });
		await reconnectAwaitingHydrate();
		answer("streaming.getConfig", {});
		await stopUnconfirmedStream(container);
		await settle();
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(sentCount("status.getStatus")).toBe(2);
		deliverStatus({ stream_lifecycle: "stopping" });
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(sentCount("status.getStatus")).toBe(2);
		expect(outstanding("status.getStatus")).toHaveLength(0);
		expect(getStatus()?.stream_lifecycle).toBe("stopping");
		expect(getOperationPhase(KEY)).toBe("pending");
		expect(controls(container)).toEqual(STOPPING_AND_START);
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("a completed Stop watchdog never stops the next live session", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await endLiveStream(container);
		await settle();
		await elapse(15_000);
		expect(outstanding("status.getStatus")).toHaveLength(1);
		answer("streaming.stop", { result: "stopped", success: true });
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		await fireEvent.click(button(container, "Done"));
		await settle();
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true });
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await settle();
		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "streaming",
		});
		await settle();
		expect(
			FakeWebSocket.log
				.filter((r) =>
					["streaming.stop", "status.getStatus", "streaming.start"].includes(
						r.path,
					),
				)
				.map((r) => r.path),
		).toEqual(["streaming.stop", "status.getStatus", "streaming.start"]);
		expect(getStreamingOptimismState()).toBe("idle");
		expect(controls(container)).toEqual([
			{ label: "Stop Stream", disabled: false },
		]);
		expect(band(container)).toBeNull();
	});

	it.each(["reconnect", "same link after unmount", "lifecycle only"] as const)(
		"a confirmed End's watchdog cannot Stop a replacement stream observed via %s",
		async (replacement) => {
			const { container, unmount } = render(LiveView);
			deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			const dialog = await openLiveStopConfirmation(container);
			deliverStatus({ stream_lifecycle: "reconfiguring" });
			await fireEvent.click(getByTestId(dialog, "live-stop-end"));
			await settle();
			expect(sentCount("streaming.stop")).toBe(1);
			answer("streaming.stop", { success: true, result: "stopped" });
			await settle();
			unmount();

			if (replacement === "reconnect") {
				await reconnectAwaitingHydrate();
				answer("streaming.getConfig", {});
				answer("status.getStatus", {
					is_streaming: true,
					stream_lifecycle: "streaming",
				});
			} else {
				deliverStatus({ stream_lifecycle: "stopping" });
				deliverStatus(
					replacement === "lifecycle only"
						? { stream_lifecycle: "idle" }
						: { is_streaming: false, stream_lifecycle: "idle" },
				);
				deliverStatus({ stream_lifecycle: "starting" });
				deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			}
			await settle();
			const reads = sentCount("status.getStatus");
			await elapse(15_000);
			if (outstanding("status.getStatus").length) {
				answer("status.getStatus", {
					is_streaming: true,
					stream_lifecycle: "streaming",
				});
				await settle();
			}
			if (outstanding("streaming.stop").length)
				answer("streaming.stop", { success: true, result: "stopped" });

			expect(sentCount("streaming.stop")).toBe(1);
			expect(sentCount("status.getStatus")).toBe(reads);
			expect(getStreamingOptimismState()).toBe("idle");
		},
	);

	it.each([false, true])(
		"a Retry click sends only for the original live stream (replaced=%s)",
		async (replaced) => {
			const { container } = render(LiveView);
			deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			await endLiveStream(container);
			await settle();
			answer("streaming.stop", { success: true, result: "stopped" });
			await elapse(15_000);
			answer("status.getStatus", {});
			await settle();
			const retry = getByTestId(container, "stop-stuck-retry");

			socket().deliver({ status: { stream_lifecycle: "stopping" } });
			if (replaced)
				socket().deliver({
					status: { is_streaming: false, stream_lifecycle: "idle" },
				});
			socket().deliver({
				status: { is_streaming: true, stream_lifecycle: "streaming" },
			});
			retry.click();
			await settle();
			if (outstanding("status.getStatus").length) {
				answer("status.getStatus", {
					is_streaming: true,
					stream_lifecycle: "streaming",
				});
				await settle();
			}
			if (outstanding("streaming.stop").length)
				answer("streaming.stop", { success: true, result: "stopped" });
			expect(sentCount("streaming.stop")).toBe(replaced ? 1 : 2);
			expect(sentCount("status.getStatus")).toBe(replaced ? 1 : 2);
			if (replaced)
				expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();
		},
	);

	it("a completed Start watchdog never reverts the next starting attempt", async () => {
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		answer("streaming.start", { success: true });
		await settle();
		await elapse(90_000);
		expect(outstanding("status.getStatus")).toHaveLength(1);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await endLiveStream(container);
		await settle();
		answer("streaming.stop", { result: "stopped", success: true });
		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		await settle();
		await fireEvent.click(button(container, "Done"));
		await settle();
		await fireEvent.click(button(container, "Start Stream"));
		await settle();
		expect(getStreamingOptimismState()).toBe("starting");
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(getStreamingOptimismState()).toBe("starting");
		expect(controls(container)).toEqual([
			{ label: "Starting...", disabled: true },
		]);
		expect(sentCount("streaming.start")).toBe(2);
		expect(sentCount("streaming.stop")).toBe(1);
		expect(sentCount("status.getStatus")).toBe(1);
	});

	it("a still-current operator Stop watchdog redispatches exactly once", async () => {
		const { container } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await endLiveStream(container);
		await settle();
		await elapse(15_000);
		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "streaming",
		});
		await settle();
		expect(sentCount("streaming.stop")).toBe(2);
		const retry = button(container, "Retry");
		expect(retry.disabled).toBe(true);
		retry.click();
		answer("streaming.stop", { result: "stopped", success: true }, "newest");
		await elapse(2_000);
		answer("status.getStatus", {
			is_streaming: false,
			stream_lifecycle: "idle",
		});
		await settle();
		expect(sentCount("streaming.stop")).toBe(2);
		expect(sentCount("status.getStatus")).toBe(2);
		expect(getStreamingOptimismState()).toBe("idle");
		expect(header(container)).toContain("Not streaming");
	});

	it("a watchdog retry waiting behind a composition write cannot Stop the next stream", async () => {
		const { container, unmount } = render(LiveView);
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		await endLiveStream(container);
		await settle();
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
		const write = sendCompositionWrite(
			{ composition_patch: { alpha: 0.5 } },
			() => true,
		);
		await elapse(15_000);
		answer("status.getStatus", {
			is_streaming: true,
			stream_lifecycle: "streaming",
		});
		await settle();
		expect(queryByTestId(container, "stop-stuck-banner")).not.toBeNull();
		expect(sentCount("streaming.stop")).toBe(1);
		unmount();

		deliverStatus({ is_streaming: false, stream_lifecycle: "idle" });
		deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
		answer("streaming.setConfig", { success: true });
		await write;
		await settle();
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it.each(["reconfiguring", "stopping"] as const)(
		"the Stop watchdog can recover a missed idle push without duplicating a pending Stop during %s",
		async (stream_lifecycle) => {
			const { container } = render(LiveView);
			deliverStatus({ is_streaming: true, stream_lifecycle: "streaming" });
			await endLiveStream(container);
			await settle();
			deliverStatus({ stream_lifecycle });
			await elapse(15_000);
			answer("status.getStatus", { is_streaming: true, stream_lifecycle });
			await settle();
			const stopsWhilePending = sentCount("streaming.stop");
			expect(queryByTestId(container, "stop-stuck-banner")).not.toBeNull();
			await elapse(2_000);
			answer("status.getStatus", {
				is_streaming: false,
				stream_lifecycle: "idle",
			});
			while (outstanding("streaming.stop").length)
				answer("streaming.stop", { success: true, result: "stopped" });
			await settle();

			expect(stopsWhilePending).toBe(1);
			expect(sentCount("streaming.stop")).toBe(1);
			expect(queryByTestId(container, "stop-stuck-banner")).toBeNull();
			expect(header(container)).toContain("Not streaming");
		},
	);
});
