import fs from "node:fs";
import path from "node:path";

import type { SourcesMessage, StreamingSetConfigInput } from "@ceraui/rpc/schemas";
import { expect, type Page, test } from "./fixtures/index.js";

import { navigateTo } from "./helpers";

/**
 * Apply-now config change — the operator-facing half (device-quality-wave3 todo 12).
 *
 * Two guarantees are proved against the REAL rendered DOM:
 *   1. a restart-requiring edit made mid-stream ASKS before restarting, and the
 *      pre-existing "apply on next start" option is the pre-selected default;
 *   2. the typed transaction phases render, and a phase from a SUPERSEDED
 *      attempt cannot strand the applying banner on screen.
 */

const TOKEN: string | null = (() => {
	try {
		const tokenPath = path.resolve(
			import.meta.dirname,
			"../../../backend/.e2e-auth-token",
		);
		const token = fs.readFileSync(tokenPath, "utf8").trim();
		return token.length > 0 ? token : null;
	} catch {
		return null;
	}
})();

type ApplyRequest = { readonly id: string; readonly input: StreamingSetConfigInput };

declare global {
	interface Window {
		__ceraApplyNow?: {
			socket: WebSocket | null;
			applyRequest?: ApplyRequest;
			injectBroadcast: (payload: unknown) => void;
		};
	}
}

function installWsHarness(token: string): void {
	if (window.__ceraApplyNow) return;
	// Once a test injects sources, the worker backend's own re-announcement must not replace them.
	let testOwnsSources = false;
	const harness: NonNullable<Window["__ceraApplyNow"]> = {
		socket: null,
		injectBroadcast(payload: unknown) {
			if (typeof payload === "object" && payload !== null && "sources" in payload) {
				testOwnsSources = true;
			}
			harness.socket?.dispatchEvent(
				new MessageEvent("message", { data: JSON.stringify(payload) }),
			);
		},
	};
	window.__ceraApplyNow = harness;
	const Real = window.WebSocket;
	class HookedWS extends Real {
		constructor(url: string | URL, protocols?: string | string[]) {
			super(url, protocols);
			harness.socket = this;
			// Registered before the app's handler; only frames from the network are trusted.
			this.addEventListener("message", (event) => {
				if (!testOwnsSources || !event.isTrusted || typeof event.data !== "string") return;
				try {
					const frame = JSON.parse(event.data);
					if (typeof frame === "object" && frame !== null && "sources" in frame) {
						event.stopImmediatePropagation();
					}
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
				}
			});
		}
		send(data: Parameters<WebSocket["send"]>[0]) {
			if (typeof data === "string") {
				try {
					const msg = JSON.parse(data);
					const rpc = Array.isArray(msg.path) ? msg.path.join(".") : undefined;
					if (rpc === "auth.login") {
						msg.input = { token, persistent_token: true };
						return super.send(JSON.stringify(msg));
					}
					if (rpc === "streaming.setConfig" && msg.input?.apply_now === true) {
						harness.applyRequest = { id: msg.id, input: msg.input };
						harness.injectBroadcast({
							"config-change": { attemptId: msg.id, phase: "applying" },
						});
						return;
					}
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
				}
			}
			return super.send(data);
		}
	}
	window.WebSocket = HookedWS;
	try {
		localStorage.setItem("auth", "e2e-token-marker");
	} catch {
		/* storage unavailable */
	}
}

function inject(page: Page, payload: unknown): Promise<void> {
	return page.evaluate((p) => {
		const harness = window.__ceraApplyNow;
		if (!harness) throw new Error("Apply-now socket harness missing");
		harness.injectBroadcast(p);
	}, payload);
}

const SERVER_CONFIG = {
	config: {
		srtla_addr: "10.0.0.1",
		srtla_port: 5000,
		pipeline: "hdmi",
		source: "hdmi",
		resolution: "1080p",
		framerate: 30,
		max_br: 6000,
	},
};

const STREAMING = { status: { is_streaming: true, stream_lifecycle: "streaming" } };

const configChange = (
	attemptId: string,
	phase: string,
	reason?: string,
): unknown => ({
	"config-change": { attemptId, phase, ...(reason ? { reason } : {}) },
});

test.describe("apply-now config change", () => {
	test.skip(
		({ browserName }) => browserName !== "chromium",
		"single-browser behavioural proof",
	);
	test.skip(!TOKEN, "requires a backend persistent auth token");

	test.beforeEach(async ({ page }, testInfo) => {
		test.skip(
			testInfo.project.name !== "desktop",
			"desktop layout drives the encoder dialog",
		);
		await page.addInitScript(installWsHarness, TOKEN as string);
		await page.goto("/");
		await navigateTo(page, "live");
		await inject(page, SERVER_CONFIG);
	});

	test("no timing choice is offered while idle", async ({ page }) => {
		await page.getByTestId("open-encoder-dialog").click();
		await expect(
			page.getByRole("dialog", { name: "Encoder Settings" }),
		).toBeVisible();

		// Nothing is live, so a restart interrupts nothing and no choice is asked.
		await expect(page.getByTestId("encoder-apply-choice")).toHaveCount(0);
	});

	test("a restart-requiring edit mid-stream asks, and defaults to next start", async ({
		page,
	}) => {
		// The dialog is mounted above the idle/live cockpit switch, so an operator
		// holding it open when the stream goes live is a real state — and it is the
		// state this whole flow exists for.
		await page.getByTestId("open-encoder-dialog").click();
		await expect(
			page.getByRole("dialog", { name: "Encoder Settings" }),
		).toBeVisible();
		await inject(page, STREAMING);

		// An untouched dialog asks nothing.
		await expect(page.getByTestId("encoder-apply-choice")).toHaveCount(0);

		// Change the framerate — a restart-requiring axis. WHICH rate is immaterial,
		// but it MUST be one the dialog actually offers: the ladder is
		// capability-gated, and whether the mock's device modes have reached the
		// client yet is a boot-ordering race, so the enabled set is legitimately
		// either {30, 60} or every rung. Selecting POSITIONALLY picked the disabled
		// `25` in the first case and hung for the full timeout.
		await page.locator("#encoder-framerate").click();
		const option = page
			.locator('[data-testid="framerate-option"]:not([aria-disabled="true"])')
			.filter({ hasNotText: "30" })
			.first();
		await expect(
			option,
			"the fixture must offer at least one enabled framerate other than 30",
		).toBeVisible();
		await option.click();

		// The edit actually landed — otherwise the choice below could be asserted
		// against a dialog nothing changed in.
		await expect(page.locator("#encoder-framerate")).not.toHaveText(/^30 fps$/);

		// The choice appears, and "apply on next start" is pre-selected — pressing
		// Save must never restart a live broadcast by itself.
		const choice = page.getByTestId("encoder-apply-choice");
		await expect(choice).toBeVisible();
		await expect(page.getByTestId("encoder-apply-next-start")).toBeChecked();
		await expect(page.getByTestId("encoder-apply-now")).not.toBeChecked();

		// And the apply-now option is a real, selectable alternative.
		await page.getByTestId("encoder-apply-now").check();
		await expect(page.getByTestId("encoder-apply-now")).toBeChecked();
	});

	test("the submitting tab reopens on the saved resolution after Stop cuts Apply short", async ({
		page,
	}) => {
		await inject(page, {
			sources: {
				hardware: "rk3588",
				sources: [{
					id: "hdmi",
					pipelineId: "hdmi",
					origin: "capture",
					kind: "hdmi",
					displayName: "HDMI Input",
					devicePath: "/dev/video0",
					modes: [
						{ width: 1920, height: 1080, framerates: [30] },
						{ width: 1280, height: 720, framerates: [30] },
					],
					supportsAudio: true,
					supportsResolutionOverride: true,
					supportsFramerateOverride: true,
					audioKind: "selectable",
					available: true,
				}],
			} satisfies SourcesMessage,
		});
		const openEncoder = page.getByTestId("open-encoder-dialog");
		const dialog = page.getByRole("dialog", { name: "Encoder Settings" });
		const resolution = dialog.locator("#encoder-resolution");
		await openEncoder.click();
		await expect(resolution).toHaveText("1080p (1920×1080)");
		await inject(page, STREAMING);
		await resolution.click();
		await page.getByRole("option", { name: "720p (1280×720)", exact: true }).click();
		await page.getByTestId("encoder-apply-now").check();
		await dialog.getByRole("button", { name: "Save", exact: true }).click();
		const applying = page.getByTestId("config-change-applying");
		await expect(applying).toBeVisible();
		const request = await page.evaluate(() => window.__ceraApplyNow?.applyRequest);
		if (!request) throw new Error("No Apply-now request reached the device");
		expect(request.input).toEqual({ resolution: "720p", apply_now: true });

		// Stop from another tab. The device never announces or saves the candidate.
		await inject(page, { status: { is_streaming: true, stream_lifecycle: "stopping" } });
		await inject(page, {
			id: request.id,
			result: {
				success: false,
				applied: {},
				configChange: {
					result: "rollback_failed",
					attemptId: request.id,
					reason: "stopped",
				},
			},
		});
		await inject(page, configChange(request.id, "rollback_failed", "stopped"));
		await inject(page, { status: { is_streaming: false, stream_lifecycle: "idle" } });
		await expect(applying).toHaveCount(0);
		await page.getByTestId("summary-done").click();
		await openEncoder.click();
		await expect(resolution).toHaveText("1080p (1920×1080)");
	});

	test("typed phases render and every terminal phase clears the applying banner", async ({
		page,
	}) => {
		await inject(page, STREAMING);
		const banner = page.getByTestId("config-change-applying");
		await expect(banner).toHaveCount(0);

		// `applying` shows live progress.
		await inject(page, configChange("attempt-1", "applying"));
		await expect(banner).toBeVisible();

		// Its own terminal phase clears it — never a stuck `applying` UI.
		await inject(page, configChange("attempt-1", "applied"));
		await expect(banner).toHaveCount(0);
	});

	test("a rollback_failed escalation clears the banner rather than stranding it", async ({
		page,
	}) => {
		await inject(page, STREAMING);
		const banner = page.getByTestId("config-change-applying");

		await inject(page, configChange("attempt-2", "applying"));
		await expect(banner).toBeVisible();

		await inject(
			page,
			configChange("attempt-2", "rollback_failed", "teardown_timeout"),
		);
		await expect(banner).toHaveCount(0);
	});

	test("a terminal phase from a SUPERSEDED attempt cannot clear the live banner", async ({
		page,
	}) => {
		await inject(page, STREAMING);
		const banner = page.getByTestId("config-change-applying");

		await inject(page, configChange("attempt-3", "applying"));
		await expect(banner).toBeVisible();

		// A late outcome from an older transaction must be fenced out.
		await inject(page, configChange("attempt-OLD", "applied"));
		await expect(banner).toBeVisible();

		// The current attempt's own outcome still settles it.
		await inject(page, configChange("attempt-3", "reverted", "not_negotiated"));
		await expect(banner).toHaveCount(0);
	});
});
