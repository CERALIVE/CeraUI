import { describe, expect, it } from "vitest";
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
