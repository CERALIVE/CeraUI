import { describe, expect, it } from "vitest";

import { streamPillState } from "./stream-pill";

describe("streamPillState", () => {
	it("is idle when nothing streams and the connection is fresh", () => {
		expect(streamPillState(false, false, false)).toBe("idle");
	});

	it("is live while streaming on a fresh connection", () => {
		expect(streamPillState(true, false, false)).toBe("live");
	});

	it("is dead, never live, while nothing sends the open stream", () => {
		expect(streamPillState(true, false, true)).toBe("dead");
		expect(streamPillState(false, false, true)).toBe("idle");
	});

	it("is offline when the connection is stale, even while streaming", () => {
		expect(streamPillState(true, true, true)).toBe("offline");
		expect(streamPillState(false, true, false)).toBe("offline");
	});
});
