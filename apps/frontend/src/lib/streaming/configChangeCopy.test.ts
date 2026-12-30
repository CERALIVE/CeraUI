import { describe, expect, it } from "vitest";

import { configChangeReport } from "./configChangeCopy";

const LL = {
	"live.encoder.applyPhase.applied": () => "New settings are live",
	"live.encoder.applyPhase.unconfirmed": () => "Change not confirmed.",
	"live.encoder.applyPhase.reverted": () => "Could not apply.",
	"live.encoder.applyPhase.rollbackFailed": () =>
		"Could not apply, and the stream stopped",
	"live.encoder.applyPhase.reasonTeardownTimeout": () =>
		"The camera was not released in time.",
	"live.encoder.applyPhase.reasonDeadlineExceeded": () =>
		"The change took longer than expected.",
	"live.encoder.applyPhase.reasonEngineLost": () =>
		"The engine stopped responding.",
	"live.encoder.applyPhase.reasonRejected": () =>
		"The device could not use those settings.",
	"live.encoder.applyPhase.reasonNoPictureToMatch": () =>
		"There is no video to match.",
	"live.encoder.applyPhase.reasonSrtNoVideo": () =>
		"The SRT input has no video.",
	"live.preview.unavailable.orientationUnavailable.body": () =>
		"The camera has no mode in that orientation.",
	"live.encoder.applyPhase.reasonUnknown": () => "Check the system logs.",
	"network.os.deviceBusy": () => "Device is busy",
	"notifications.saveFailed": () => "Save failed",
	"notifications.saved": () => "Saved",
} satisfies Parameters<typeof configChangeReport>[1];

describe("config-change operator copy", () => {
	it("warns without a stop or log hint only for the exact live picture verdict", () => {
		const change = {
			result: "rollback_failed",
			attemptId: "a1",
			reason: "picture_unconfirmed_live",
		} as const;
		expect(configChangeReport(change, LL)).toEqual({
			level: "warning",
			message: "Change not confirmed.",
		});
		expect(
			configChangeReport({ ...change, reason: `${change.reason}_other` }, LL),
		).toEqual({
			level: "error",
			message: "Could not apply, and the stream stopped Check the system logs.",
			reasonKey: "live.encoder.applyPhase.reasonUnknown",
		});
		expect(
			configChangeReport({ ...change, result: "reverted" }, LL)?.message,
		).toBe("Could not apply. Check the system logs.");
	});

	it("reports applied as a success", () => {
		expect(
			configChangeReport({ result: "applied", attemptId: "a1" }, LL),
		).toEqual({
			level: "success",
			message: "New settings are live",
		});
	});

	it("confirms a receipted save without claiming the settings are live", () => {
		const change = {
			result: "applied",
			attemptId: "a1",
			confirmation: "saved",
		} as const;
		expect(configChangeReport(change, LL)).toEqual({
			level: "success",
			message: "Saved",
		});
	});

	it("reports reverted as a WARNING, not a success — the save was accepted but nothing changed", () => {
		const report = configChangeReport(
			{ result: "reverted", attemptId: "a1", reason: "not_negotiated" },
			LL,
		);
		expect(report?.level).toBe("warning");
		expect(report?.message).toContain("Could not apply.");
	});

	it("maps the teardown_timeout escalation to keyed operator copy", () => {
		const report = configChangeReport(
			{
				result: "rollback_failed",
				attemptId: "a1",
				reason: "teardown_timeout",
			},
			LL,
		);
		expect(report?.level).toBe("error");
		expect(report?.message).toContain("and the stream stopped");
		expect(report?.message).toContain("The camera was not released in time.");
	});

	it("reports nothing for a change a Stop cut short, and still reports a rollback that was not a Stop", () => {
		expect(
			configChangeReport(
				{ result: "rollback_failed", attemptId: "a1", reason: "stopped" },
				LL,
			),
		).toBeUndefined();
		expect(
			configChangeReport(
				{
					result: "rollback_failed",
					attemptId: "a1",
					reason: "teardown_timeout",
				},
				LL,
			)?.level,
		).toBe("error");
	});

	it.each([
		["change_deadline_exceeded", "The change took longer than expected."],
		["engine_connection_lost", "The engine stopped responding."],
	])(
		"reports an unconfirmed change without claiming stream termination for %s",
		(reason, detail) => {
			const report = configChangeReport(
				{ result: "rollback_failed", attemptId: "a1", reason },
				LL,
			);

			expect(report?.level).toBe("error");
			expect(report?.message).toBe(`Change not confirmed. ${detail}`);
		},
	);

	it("reports a refused change as a warning naming the refusal, never a rollback failure", () => {
		const report = configChangeReport(
			{ result: "reverted", attemptId: "a1", reason: "change_rejected" },
			LL,
		);
		expect(report?.level).toBe("warning");
		expect(report?.message).toContain("could not use those settings");
		expect(report?.message).not.toContain("stream stopped");
	});

	it("NEVER renders a raw engine reason — an unmapped token points at the logs instead", () => {
		const report = configChangeReport(
			{
				result: "rollback_failed",
				attemptId: "a1",
				reason: "alsa: hw:CARD=rockchiphdmiin is busy",
			},
			LL,
		);
		expect(report?.message).not.toContain("hw:CARD=");
		expect(report?.message).toContain("Check the system logs.");
	});

	it("names the reason sentence's key, so a sentence that points to the logs can offer them", () => {
		const keyOf = (result: "reverted" | "rollback_failed", reason?: string) =>
			configChangeReport({ result, attemptId: "a1", reason }, LL)?.reasonKey;

		expect(keyOf("rollback_failed", "alsa: hw:CARD=x is busy")).toBe(
			"live.encoder.applyPhase.reasonUnknown",
		);
		expect(keyOf("reverted")).toBe("live.encoder.applyPhase.reasonUnknown");
		expect(keyOf("reverted", "change_rejected")).toBe(
			"live.encoder.applyPhase.reasonRejected",
		);
		expect(keyOf("reverted", "no-picture-to-match")).toBe(
			"live.encoder.applyPhase.reasonNoPictureToMatch",
		);
		expect(keyOf("reverted", "srt-input-unavailable")).toBe(
			"live.encoder.applyPhase.reasonSrtNoVideo",
		);
		expect(keyOf("reverted", "source-orientation-unavailable")).toBe(
			"live.preview.unavailable.orientationUnavailable.body",
		);
		expect(keyOf("rollback_failed", "teardown_timeout")).toBe(
			"live.encoder.applyPhase.reasonTeardownTimeout",
		);
		expect(keyOf("rollback_failed", "change_deadline_exceeded")).toBe(
			"live.encoder.applyPhase.reasonDeadlineExceeded",
		);
		expect(keyOf("reverted", "engine_connection_lost")).toBe(
			"live.encoder.applyPhase.reasonEngineLost",
		);
		expect(
			configChangeReport({ result: "applied", attemptId: "a1" }, LL)?.reasonKey,
		).toBeUndefined();
		expect(
			configChangeReport({ result: "busy" }, LL)?.reasonKey,
		).toBeUndefined();
	});

	const busy = { level: "error", message: "Device is busy" };
	const unconfirmed = { level: "warning", message: "Change not confirmed." };
	const failed = { level: "error", message: "Save failed" };

	it("calls a busy device busy", () => {
		expect(configChangeReport({ result: "busy" }, LL)).toEqual(busy);
		expect(configChangeReport({ result: "busy" }, LL, true)).toEqual(busy);
	});

	it.each([
		// The device never looked at the settings, and they can be live by now.
		["live_session_mismatch", unconfirmed, busy],
		["live_program_unconfirmed", unconfirmed, busy],
		// It looked and said no. Nothing was applied or saved.
		["live_camera_unconfirmed", failed, failed],
		["live_output_unconfirmed", failed, failed],
		["live_format_unconfirmed", failed, failed],
		["live_capabilities_unconfirmed", failed, failed],
		["live_route_mismatch", failed, failed],
		["live_output_mixed", failed, failed],
		["change_config_unsupported", failed, failed],
		["change_receipt_capacity", failed, failed],
		["change_rejected", failed, failed],
		["a reason this page does not know", failed, failed],
	])(
		"words the refusal %s for what it proves, alone and while another change runs",
		(reason, alone, besideAnother) => {
			const change = { result: "rejected", reason } as const;
			expect(configChangeReport(change, LL)).toEqual(alone);
			expect(configChangeReport(change, LL, true)).toEqual(besideAnother);
		},
	);
});
