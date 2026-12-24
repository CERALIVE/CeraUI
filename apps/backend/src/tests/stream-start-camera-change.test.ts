import { expect, test } from "bun:test";
import { launchHarness } from "./helpers/scoped-start-harness.ts";

for (const order of ["hdmi-first", "usb-first"] as const) {
	test(`${order}: retry the selected USB input despite empty HDMI`, async () => {
		const h = await launchHarness(`source-changed-${order}`);
		const result = await h.start("ui", "/dev/video1");
		expect(h.startInputs).toEqual(["/dev/video1", "/dev/video1"]);
		expect(result.result).toBe("started");
	});

	test(`${order}: a USB reconnect cannot trigger a retry for selected HDMI`, async () => {
		const h = await launchHarness(`source-changed-${order}`);
		const result = await h.start("ui", "/dev/video0");
		expect(h.startInputs).toEqual(["/dev/video0"]);
		expect(result).toMatchObject({
			result: "failed",
			failure: { captureCause: "no_signal", retriable: false },
		});
	});
}

test.each([undefined, "/dev/video10"])(
	"fall back to the first cause when input %s has no exact match",
	async (inputId) => {
		const h = await launchHarness("source-changed-hdmi-first");
		const result = await h.start("ui", inputId);
		expect(h.startInputs).toEqual([inputId]);
		expect(result).toMatchObject({
			result: "failed",
			failure: { captureCause: "no_signal", retriable: false },
		});
	},
);

test("a camera change gets a fresh Start after observing idle", async () => {
	const h = await launchHarness("source-changed");
	expect(await h.start()).toMatchObject({ result: "started" });
	expect(h.prepares()).toHaveLength(2);
	expect(h.starts()).toHaveLength(2);
	expect(h.stops()).toEqual([]);
	expect(h.failures).toEqual([]);
});

test("a second camera change ends the retry", async () => {
	const h = await launchHarness("source-changed-again");
	expect(await h.start()).toMatchObject({
		result: "failed",
		failure: { captureCause: "source-changed" },
	});
	expect(h.starts()).toHaveLength(2);
	expect(h.failures).toEqual(["capture_source_unavailable"]);
});

test("a competing stream prevents the camera retry", async () => {
	const h = await launchHarness("source-changed-foreign");
	expect(await h.start()).toMatchObject({ result: "failed" });
	expect(h.starts()).toHaveLength(1);
	expect(h.stops()).toEqual([]);
	expect(h.view().physical).toBe("foreign");
});

test("operator Stop during camera backoff cancels the next Start", async () => {
	const h = await launchHarness("source-changed");
	const starting = h.start();
	expect(await Promise.race([h.retry, starting])).toBeUndefined();
	await h.stop();
	expect(await starting).toMatchObject({
		result: "cancelled",
		stopCause: "operator",
	});
	expect(h.starts()).toHaveLength(1);
	expect(h.failures).toEqual([]);
});
