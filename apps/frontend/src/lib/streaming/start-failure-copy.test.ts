import { describe, expect, it } from "vitest";

import { en } from "../../tests/helpers/catalog";
import { startFailureMessage } from "./start-failure-copy";

describe("managed SRTLA start failures", () => {
	const failure = {
		class: "start_invalid",
		phase: "params",
		retriable: false,
	} as const;
	it("opens Network for an unavailable family, not stream setup", () => {
		const copy = startFailureMessage(
			{ ...failure, code: "relay_family_unavailable" },
			false,
			true,
		);
		expect(copy.step).toBe("openNetwork");
		expect(copy.message).toContain("IPv4");
		expect(copy.message).toContain("IPv6");
	});
	it("directs an unconfirmed placement to setup without exposing the wire code", () => {
		const copy = startFailureMessage(
			{ ...failure, code: "relay_prepare_failed" },
			false,
			true,
		);
		expect(copy.step).toBe("openSetup");
		expect(copy.message).toContain("The relay address could not be confirmed.");
	});
});

describe("no picture to match", () => {
	it("says the two ways forward and nothing about logs or retrying", () => {
		expect(
			startFailureMessage(
				{
					class: "no_picture_to_match",
					phase: "start-rpc",
					retriable: false,
				},
				false,
				true,
			),
		).toEqual({
			step: undefined,
			message: en.notifications.streamStartNoPictureToMatchFailed,
		});
	});
});

describe("a refused camera orientation", () => {
	it("names the orientation and opens stream setup; never retried", () => {
		const copy = startFailureMessage(
			{
				class: "start_invalid",
				phase: "start-rpc",
				retriable: false,
				code: "source_orientation_unavailable",
			},
			false,
			true,
		);
		expect(copy.step).toBe("openSetup");
		expect(copy.message).toContain(
			"The camera has no mode in the orientation you chose at this resolution and frame rate.",
		);
	});
});
