import AxeBuilder from "@axe-core/playwright";
import type { Page, WebSocketRoute } from "@playwright/test";

import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo } from "./helpers/index.js";

/**
 * Capture failover — standby and suspension bands, backup-camera modes, the
 * "Match this camera" action (capture-failover-resilience todo 21), end-to-end.
 *
 * The engine's capture block rides `status.active_encode.capture`, so every
 * state here is driven by injecting status frames over the page's own
 * authenticated socket (the `live-source-switch.spec.ts` proxy): the mock
 * backend's own status echoes are rewritten to the test-owned streaming flag
 * and `active_encode`, and `streaming.setConfig` is captured + fake-resolved so
 * the match action's payload can be asserted without mutating the shared mock.
 *
 * One walk, four states: normal → degraded (rate-adapted, retimed backup) →
 * standby (every camera lost) → normal again.
 */

let pageWs: WebSocketRoute | null = null;
let activeEncode: Record<string, unknown> | undefined;
const setConfigCalls: Record<string, unknown>[] = [];
/** Extra status fields of the test's stream. With a program, capabilities are the test's too. */
let program: {
	program_session?: string | null;
	stream_lifecycle?: string;
	layout_switch?: Record<string, boolean> | null;
} = {};
/** Set to `[]` to keep the device from answering until the test does. */
let heldReplies: ((result: unknown) => void)[] | undefined;

function send(payload: unknown): void {
	pageWs?.send(JSON.stringify(payload));
}

function captureSource(
	id: string,
	displayName: string,
): Record<string, unknown> {
	return {
		origin: "capture",
		id,
		pipelineId: "libuvch264",
		kind: "uvc_h264",
		displayName,
		devicePath: `/dev/${id}`,
		modes: [{ width: 1920, height: 1080, framerates: [30, 60] }],
		supportsAudio: false,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		defaultResolution: "1080p",
		defaultFramerate: 30,
		audioKind: "none",
		available: true,
	};
}

const MAIN = captureSource("video0", "Main Camera");
const BACKUP = captureSource("video1", "Backup Camera");

const TARGETS = [
	{
		input_id: "video0",
		kind: "capture",
		source_width: 3840,
		source_height: 2160,
		source_framerate: 60,
	},
	{
		input_id: "video1",
		kind: "capture",
		source_width: 1920,
		source_height: 1080,
		source_framerate: 30,
	},
];

function encodeState(
	activeInput: string,
	capture: Record<string, unknown>,
	switchTargets: Record<string, unknown>[] = TARGETS,
): Record<string, unknown> {
	return {
		active_input: activeInput,
		resolution: "3840x2160",
		framerate: 60,
		codec: "h265",
		switch_targets: switchTargets,
		capture,
	};
}

const NORMAL = encodeState("video0", {
	state: "normal",
	live_inputs: ["video0", "video1"],
	degraded_inputs: [],
	failover_rate_policy: "retime",
});

const RATE_ADAPTED_RETIMED = encodeState("video1", {
	state: "degraded",
	live_inputs: ["video1"],
	degraded_inputs: [{ input_id: "video0", cause: "no_signal" }],
	failover_rate_policy: "retime",
	suspension: { kind: "rate_adapted", since_ms: 1, resume_attempts: 0 },
	active_source: {
		input_id: "video1",
		width: 1920,
		height: 1080,
		framerate: 30,
		retimed: true,
		rescaled: true,
	},
});

const STANDBY = encodeState(
	"standby",
	{
		state: "standby",
		live_inputs: [],
		degraded_inputs: [
			{ input_id: "video0", cause: "no_signal" },
			{ input_id: "video1", cause: "no_signal" },
		],
		failover_rate_policy: "retime",
		standby_since_ms: 1,
		// The engine keeps reporting what waits for the camera while viewers see black.
		suspension: { kind: "rate_adapted", since_ms: 1, resume_attempts: 0 },
	},
	[],
);

/** The engine's word on a lost network input: it returns by itself, or it has ended. */
function networkStandby(autoResume: boolean): Record<string, unknown> {
	return encodeState(
		"standby",
		{
			state: "standby",
			live_inputs: [],
			degraded_inputs: [],
			failover_rate_policy: "retime",
			standby_since_ms: 1,
			network_auto_resume: autoResume,
		},
		[],
	);
}

// The mock backend stays idle. Its echoes must describe the same live
// lifecycle as the injected pictures or the cockpit cannot offer Match.
function liveStatus() {
	return {
		is_streaming: true,
		stream_lifecycle: "streaming",
		active_encode: activeEncode,
		...program,
	};
}

function publishStatus(): void {
	send({ status: liveStatus() });
}

test.describe("Capture failover (functional)", () => {
	test.beforeEach(async ({ page }, testInfo) => {
		test.skip(
			testInfo.project.name !== "desktop",
			"desktop layout drives the live cockpit; mobile/kiosk/RTL are the @visual suite",
		);

		pageWs = null;
		activeEncode = NORMAL;
		setConfigCalls.length = 0;
		program = {};
		heldReplies = undefined;

		await page.routeWebSocket(/:(3002|31\d\d|6173|8090|8091)\//, (ws) => {
			pageWs = ws;
			const server = ws.connectToServer();

			ws.onMessage((m) => {
				const text = typeof m === "string" ? m : m.toString();
				try {
					const frame = JSON.parse(text) as {
						id?: string | number;
						path?: unknown;
						input?: Record<string, unknown>;
					};
					const rpc = Array.isArray(frame.path) ? frame.path.join(".") : null;
					if (rpc === "streaming.setConfig") {
						setConfigCalls.push(frame.input ?? {});
						if (frame.id !== undefined) {
							const answer = (result: unknown) =>
								ws.send(JSON.stringify({ id: frame.id, result }));
							if (heldReplies) heldReplies.push(answer);
							else answer({ success: true, applied: frame.input ?? {} });
						}
						return;
					}
				} catch {
					/* non-RPC frame */
				}
				server.send(m);
			});

			server.onMessage((m) => {
				const text = typeof m === "string" ? m : m.toString();
				try {
					const frame = JSON.parse(text) as { status?: Record<string, unknown> };
					if ("devices" in (frame as object)) return;
					if ("sources" in (frame as object)) return;
					if ("capabilities" in (frame as object) && "program_session" in program) return;
					if (frame?.status && typeof frame.status === "object") {
						Object.assign(frame.status, liveStatus());
						ws.send(JSON.stringify(frame));
						return;
					}
				} catch {
					/* non-JSON / binary frame */
				}
				ws.send(m);
			});
		});

		await page.goto("/");
		await ensureAuthenticated(page);
		await navigateTo(page, "live");

		send({
			config: {
				srtla_addr: "127.0.0.1",
				srtla_port: 5000,
				srt_streamid: "e2e",
				max_br: 6000,
				pipeline: "libuvch264",
				source: "video0",
				resolution: "2160p",
				framerate: 60,
				asrc: "Auto",
			},
		});
		send({ sources: { hardware: "rk3588", sources: [MAIN, BACKUP] } });
		publishStatus();
		await expect(page.getByTestId("live-cockpit")).toBeVisible({ timeout: 15_000 });
	});

	test("normal → rate-adapted → standby → normal: bands, chips, and the match action follow the engine", async ({
		page,
	}: {
		page: Page;
	}) => {
		const card = page.getByTestId("live-source-switch");
		await expect(card).toBeVisible();

		// NORMAL: the mode chips name each camera's reported signal, the main
		// camera is affirmed active, and no capture band is on screen.
		await expect(page.getByTestId("source-mode-chip-video0")).toHaveText("2160p60");
		await expect(page.getByTestId("source-mode-chip-video1")).toHaveText("1080p30");
		await expect(page.getByTestId("source-selected-video0")).toBeVisible();
		await expect(page.getByTestId("capture-standby-banner")).toHaveCount(0);
		await expect(page.getByTestId("rate-adapted-banner")).toHaveCount(0);
		await expect(page.getByTestId("source-retimed-indicator")).toHaveCount(0);
		await expect(page.getByTestId("match-camera-action")).toHaveCount(0);

		// DEGRADED: the engine failed over to the slower backup and is repeating
		// frames to keep the operator's 2160p60 — the band names that real output, not the
		// backup's 1080p30, the active row shows the indicator, and the match action is offered.
		activeEncode = RATE_ADAPTED_RETIMED;
		publishStatus();
		const adapted = page.getByTestId("rate-adapted-banner");
		await expect(adapted).toBeVisible();
		await expect(adapted).toHaveAttribute("role", "status");
		await expect(adapted).toHaveAttribute("data-mode", "2160p 60fps");
		await expect(adapted).toContainText("2160p 60fps");
		await expect(page.getByTestId("source-selected-video1")).toBeVisible();
		await expect(page.getByTestId("source-retimed-indicator")).toBeVisible();
		await expect(page.getByTestId("source-retimed-indicator")).toContainText(
			"Repeating frames",
		);
		await expect(page.getByTestId("active-source-lost-banner")).toHaveCount(0);
		await expect(page.getByTestId("capture-standby-banner")).toHaveCount(0);

		// No engine token or device node reaches the operator.
		for (const token of ["rate_adapted", "/dev/video1", "retime"]) {
			await expect(adapted).not.toContainText(token);
		}

		// STANDBY: every camera is gone. The standby band replaces the source-lost
		// and signal-lost alerts, the standby leg is never a row, and every camera
		// row offers Switch (they all stay rejoinable).
		activeEncode = STANDBY;
		publishStatus();
		const standby = page.getByTestId("capture-standby-banner");
		await expect(standby).toBeVisible();
		await expect(standby).toHaveAttribute("role", "status");
		await expect(standby).toContainText("on standby");
		await expect(page.getByTestId("active-source-lost-banner")).toHaveCount(0);
		await expect(page.getByTestId("video-signal-lost-banner")).toHaveCount(0);
		await expect(page.getByTestId("rate-adapted-banner")).toHaveCount(0);
		await expect(page.getByTestId("match-camera-action")).toHaveCount(0);
		await expect(page.locator('[data-source-switch-row="standby"]')).toHaveCount(0);
		await expect(page.getByTestId("live-summary-strip")).not.toContainText("standby");

		// BACK TO NORMAL: everything clears in one frame.
		activeEncode = NORMAL;
		publishStatus();
		await expect(page.getByTestId("capture-standby-banner")).toHaveCount(0);
		await expect(page.getByTestId("rate-adapted-banner")).toHaveCount(0);
		await expect(page.getByTestId("source-selected-video0")).toBeVisible();
		await expect(page.getByTestId("source-retimed-indicator")).toHaveCount(0);
	});

	test("a lost network input asks for a restart only when the engine will not bring it back", async ({
		page,
	}: {
		page: Page;
	}) => {
		const standby = page.getByTestId("capture-standby-banner");
		activeEncode = networkStandby(true);
		publishStatus();
		await expect(standby).toContainText("No video reaching your stream");
		await expect(standby).toContainText("switches back by itself when the video returns");
		await expect(standby).not.toContainText("Press Stop Stream");

		activeEncode = networkStandby(false);
		publishStatus();
		await expect(standby).toContainText("Press Stop Stream, then Start Stream");
		await expect(standby).not.toContainText("by itself when");

		activeEncode = NORMAL;
		publishStatus();
		await expect(standby).toHaveCount(0);
	});

	test("'Match this camera' confirms first, then saves the backup's mode as an apply-now setConfig", async ({
		page,
	}: {
		page: Page;
	}) => {
		activeEncode = RATE_ADAPTED_RETIMED;
		publishStatus();

		const action = page.getByTestId("match-camera-action");
		await expect(action).toBeVisible();
		const trigger = action.getByRole("button", { name: /Match this camera \(1080p30\)/ });
		await expect(trigger).toBeVisible();
		await trigger.click();

		// The dialog states the pause and that the mode becomes the settings;
		// nothing is dispatched until the operator confirms.
		const dialog = page.getByRole("alertdialog");
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText("Match this camera?");
		await expect(dialog).toContainText("may pause for a few seconds");
		await expect(dialog).toContainText("1080p30");
		expect(setConfigCalls).toHaveLength(0);

		await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(dialog).toHaveCount(0);
		expect(setConfigCalls).toHaveLength(0);

		await trigger.click();
		await expect(page.getByRole("alertdialog")).toBeVisible();
		await page
			.getByRole("alertdialog")
			.getByRole("button", { name: "Match camera", exact: true })
			.click();

		await expect.poll(() => setConfigCalls.length, { timeout: 5_000 }).toBe(1);
		expect(setConfigCalls[0]).toMatchObject({
			resolution: "1080p",
			framerate: 30,
			apply_now: true,
		});
		expect(setConfigCalls[0]).not.toHaveProperty("source");
		expect(setConfigCalls[0]).not.toHaveProperty("max_br");
		expect(setConfigCalls[0]).not.toHaveProperty("failover_rate_policy");
	});

	test("under the adapt policy the engine already matched — no indicator, no match action", async ({
		page,
	}: {
		page: Page;
	}) => {
		activeEncode = encodeState("video1", {
			state: "degraded",
			live_inputs: ["video1"],
			degraded_inputs: [{ input_id: "video0", cause: "no_signal" }],
			failover_rate_policy: "adapt",
			suspension: { kind: "rate_adapted", since_ms: 1, resume_attempts: 0 },
			active_source: {
				input_id: "video1",
				width: 1920,
				height: 1080,
				framerate: 30,
				retimed: false,
				rescaled: false,
			},
		});
		publishStatus();

		await expect(page.getByTestId("rate-adapted-banner")).toBeVisible();
		await expect(page.getByTestId("source-selected-video1")).toBeVisible();
		await expect(page.getByTestId("source-retimed-indicator")).toHaveCount(0);
		await expect(page.getByTestId("match-camera-action")).toHaveCount(0);
	});

	for (const [width, held] of [
		[1280, "Match"],
		[390, "Match"],
		[1280, "Match and the swap of a waiting layout"],
		[390, "Match and the swap of a waiting layout"],
	] as const) {
		test(`a running change holds ${held} in place at ${width}px, says why and keeps keyboard focus`, async ({
			page,
		}: {
			page: Page;
		}) => {
			await page.setViewportSize({ width, height: 900 });
			const session = crypto.randomUUID();
			const waits = held !== "Match";
			const steady = { program_session: session, ...(waits && { layout_switch: { video1: true } }) };
			program = steady;
			heldReplies = [];
			activeEncode = {
				...RATE_ADAPTED_RETIMED,
				input_codec: "h264",
				passthrough: false,
				...(waits && {
					capture: {
						...(RATE_ADAPTED_RETIMED.capture as object),
						suspension: { kind: "composition_primary_absent", since_ms: 1, resume_attempts: 0 },
					},
				}),
			};
			send({
				capabilities: {
					features: ["live-program-output"],
					platform: {
						supports_h265: true,
						hardware_accelerated: true,
						max_resolution: "2160p",
					},
					encoder: {
						codecs: ["h264", "h265"],
						bitrate_range: { min: 500, max: 20000, unit: "kbps" },
					},
					sources: [
						{
							id: "libuvch264",
							supports_audio: false,
							supports_resolution_override: true,
							supports_framerate_override: true,
							default_resolution: "1920x1080",
							default_framerate: 30,
						},
					],
				},
			});
			publishStatus();
			const match = page.getByRole("button", { name: /Match this camera \(1080p30\)/ });
			await expect(match).toBeVisible();
			const swap = page
				.locator('[data-active="true"]')
				.getByRole("button", { name: "Switch \u2013 Backup Camera", exact: true });
			await expect(swap).toHaveCount(waits ? 1 : 0);
			const encoder = page.getByTestId("open-encoder-dialog");
			await expect(encoder).toBeVisible();
			const label = await new AxeBuilder({ page })
				.include('[data-testid="match-camera-action"]')
				.withRules("color-contrast")
				.analyze();
			// White on white counts as "incomplete" there, not as a violation.
			expect([...label.violations, ...label.incomplete]).toEqual([]);
			expect(label.passes).toHaveLength(1);
			// Each control inside its own card: the card's height, then the control's box.
			const places = () =>
				page.evaluate(() =>
					[
						["live-summary-strip", '[data-testid="open-encoder-dialog"]'],
						["live-source-switch", '[data-testid="match-camera-action"]'],
						["live-source-switch", '[data-active="true"] [data-switch-input]'],
					].map(([id, selector]) => {
						const root = document.querySelector(`[data-testid="${id}"]`);
						const card = root?.getBoundingClientRect();
						const control = root?.querySelector(selector)?.getBoundingClientRect();
						if (!card || !control) return selector;
						return [
							card.height,
							control.left - card.left,
							control.top - card.top,
							control.width,
							control.height,
						].map(Math.round);
					}),
				);
			const before = await places();

			await match.focus();
			await page.keyboard.press("Enter");
			const dialog = page.getByRole("alertdialog");
			await dialog.getByRole("button", { name: "Match camera", exact: true }).focus();
			await page.keyboard.press("Enter");
			await expect(dialog).toHaveCount(0);
			expect(setConfigCalls).toEqual([
				{
					resolution: "1080p",
					framerate: 30,
					apply_now: true,
					temporary_output_for: session,
				},
			]);

			// The device starts the change and names no program until it is over.
			program = {
				program_session: null,
				stream_lifecycle: "reconfiguring",
				...(waits && { layout_switch: null }),
			};
			publishStatus();
			await expect(page.getByTestId("config-change-pending")).toBeVisible();
			await expect(match).toHaveAttribute("aria-disabled", "true");
			await expect(match).toHaveAccessibleDescription("Applying…");
			await expect(page.getByTestId("match-camera-reason")).toBeVisible();
			await expect(match).toBeFocused();
			expect(await places()).toEqual(before);
			await page.keyboard.press("Enter");
			await expect(dialog).toHaveCount(0);
			expect(setConfigCalls).toHaveLength(1);
			if (waits) {
				await page.keyboard.press("Tab");
				await expect(swap).toBeFocused();
				await expect(swap).toHaveAttribute("aria-disabled", "true");
				await expect(swap).toHaveAccessibleDescription("Applying…");
				await page.keyboard.press("Enter");
				await expect(swap).toHaveText("Switch");
			}

			// Beside the locked Save, not at the end of what the dialog scrolls.
			await encoder.click();
			const save = page.getByRole("dialog").getByRole("button", { name: "Save", exact: true });
			await expect(save).toBeDisabled();
			await expect(save).toHaveAccessibleDescription("Applying…");
			await expect(page.getByTestId("app-dialog-primary-reason")).toBeInViewport({ ratio: 1 });
			await page.keyboard.press("Escape");
			await expect(page.getByRole("dialog")).toHaveCount(0);
			await match.focus();

			program = steady;
			for (const answer of heldReplies)
				answer({
					success: false,
					applied: {},
					configChange: { result: "rejected", reason: "live_output_unconfirmed" },
				});
			publishStatus();
			await expect(page.getByText("Failed to save").first()).toBeVisible();
			await expect(match).not.toHaveAttribute("aria-disabled", "true");
			await expect(match).toBeFocused();
			await expect(swap).toHaveCount(waits ? 1 : 0);
			if (waits) await expect(swap).not.toHaveAttribute("aria-disabled", "true");
			expect(await places()).toEqual(before);
		});
	}
});
