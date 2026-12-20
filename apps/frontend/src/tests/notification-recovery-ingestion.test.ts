/**
 * Regression lock: a backend `remove` frame must drop the notification from the
 * PERSISTENT panel, not just the transient toast stream.
 *
 * The two raise-only notifications this covers — `hdmi_error` ("No HDMI signal
 * detected") and the `cerastream` channel carrying `capture_video_error` — never
 * emitted a `remove` at all, so the panel entry outlived the condition for the
 * whole session. The backend half now retracts on real recovery evidence; this
 * pins the frontend half that makes the retraction visible, driven through the
 * REAL `subscriptions.svelte` ingestion handler rather than the store directly.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const handlers: { message?: (t: string, d: unknown, s?: number) => void } = {};

vi.mock("$lib/rpc/client", () => ({
	rpc: {},
	rpcClient: {
		onMessage: (fn: (t: string, d: unknown, s?: number) => void) => {
			handlers.message = fn;
		},
		onConnectionChange: () => undefined,
		connect: () => undefined,
		getSocket: () => undefined,
		sendLegacy: () => undefined,
	},
}));

import { initSubscriptions, resetState } from "$lib/rpc/subscriptions.svelte";
import {
	clearNotifications,
	getActive,
	getPersistent,
	push,
} from "$lib/stores/notifications.svelte";

function notice(name: string, msg: string, revision: number) {
	return {
		name,
		type: "error",
		msg,
		is_dismissable: true,
		is_persistent: true,
		duration: 0,
		revision,
	};
}

function show(name: string, msg: string, revision: number): void {
	handlers.message?.("notification", { show: [notice(name, msg, revision)] });
}

function remove(name: string, revision: number): void {
	handlers.message?.("notification", { remove: [{ id: name, revision }] });
}

function persistentNames(): string[] {
	return getPersistent().map((n) => n.name);
}

describe("persistent notifications are retractable", () => {
	beforeEach(() => {
		resetState();
		clearNotifications();
		initSubscriptions();
	});

	it("drops hdmi_error from the panel when the backend retracts it", () => {
		show("hdmi_error", "No HDMI signal detected", 1);
		expect(persistentNames()).toContain("hdmi_error");

		remove("hdmi_error", 2);

		expect(persistentNames()).not.toContain("hdmi_error");
	});

	it("drops the cerastream capture error from the panel when the backend retracts it", () => {
		show(
			"cerastream",
			"Capture card error (video). No automatic restart is scheduled.",
			1,
		);
		expect(persistentNames()).toContain("cerastream");

		remove("cerastream", 2);

		expect(persistentNames()).not.toContain("cerastream");
	});

	it("a reconnect replay that carries a retained withdrawal drops a standing update offer from an open tab", () => {
		// Given an open tab still showing the offer after the backend restarted.
		show("ceralive_update", "A CeraLive update is available.", 7);
		show("update:updates-available:os:2026.12.0", "Updates are available.", 8);

		// When the new process replays its standing notices with the withdrawal it kept.
		handlers.message?.("notification", {
			replay: true,
			show: [],
			remove: [{ id: "ceralive_update", revision: 1 }],
		});

		// Then only the withdrawn offer leaves; the OS offer on the same surface stays.
		expect(persistentNames()).toEqual([
			"update:updates-available:os:2026.12.0",
		]);
	});

	it("drops a standing update offer from the separate frames an authenticating tab receives", () => {
		// Given an open tab still showing the offer after the backend restarted.
		const os = notice(
			"update:updates-available:os:2026.12.0",
			"Updates are available.",
			8,
		);
		show("ceralive_update", "A CeraLive update is available.", 7);
		show(os.name, os.msg, os.revision);

		// When it authenticates: the show replay, then the owner's typed and pre-#183 removals.
		handlers.message?.("notification", { replay: true, show: [os] });
		expect(persistentNames()).toContain("ceralive_update");
		handlers.message?.("notification", {
			remove: [{ id: "ceralive_update", revision: 1 }],
		});
		handlers.message?.("notification", { remove: ["ceralive_update"] });

		// Then only the withdrawn offer leaves.
		expect(persistentNames()).toEqual([os.name]);
	});

	describe("a login's full list ends what that device process no longer shows", () => {
		const sent = (name: string, revision: number, publisher = "device-a") => ({
			...notice(name, name, revision),
			publisher,
		});
		const frame = (data: object) => handlers.message?.("notification", data);
		const login = (publisher: string | undefined, ...show: object[]) =>
			frame({ replay: true, show, publisher });

		it("drops a notice withdrawn while this tab was offline and keeps the rest", () => {
			const standing = sent("hdmi_error", 2);
			frame({ show: [sent("srt_input_lost", 1), standing] });

			login("device-a", standing);
			expect(persistentNames()).toEqual(["hdmi_error"]);

			login("device-a");
			expect(persistentNames()).toEqual([]);
		});

		it("keeps the notices of an earlier process: a restarted device has not raised them again yet", () => {
			frame({ show: [sent("srt_input_lost", 9), sent("hdmi_error", 8)] });

			login("device-b", sent("hdmi_error", 1, "device-b"));

			expect(persistentNames().sort()).toEqual([
				"hdmi_error",
				"srt_input_lost",
			]);
		});

		it("drops nothing for a device that does not say its list is complete", () => {
			frame({ show: [sent("srt_input_lost", 1)] });

			login(undefined);

			expect(persistentNames()).toEqual(["srt_input_lost"]);
		});

		it("keeps the page's own notices and one-off toasts", () => {
			const { revision: _, ...own } = notice("page-own", "Reload", 0);
			push(own as Parameters<typeof push>[0]);
			frame({ show: [{ ...own, name: "toast", is_persistent: false }] });

			login("device-a");

			expect(getActive().map((n) => n.name)).toEqual(["page-own", "toast"]);
		});

		it("drops nothing on a notice that arrives as it happens", () => {
			frame({ show: [sent("srt_input_lost", 1)] });
			frame({ show: [sent("hdmi_error", 2)] });

			expect(persistentNames().sort()).toEqual([
				"hdmi_error",
				"srt_input_lost",
			]);
		});
	});

	it("ignores the pre-#183 string removal that accompanies a typed one", () => {
		show("ceralive_update", "A CeraLive update is available.", 7);

		// The device sends this form for older open tabs; this frontend uses the typed frame.
		handlers.message?.("notification", { remove: ["ceralive_update"] });
		expect(persistentNames()).toEqual(["ceralive_update"]);

		remove("ceralive_update", 8);
		expect(persistentNames()).toEqual([]);
	});

	it("retracts only the named notification, leaving the rest of the panel intact", () => {
		show("hdmi_error", "No HDMI signal detected", 1);
		show("no_internet", "No internet connection", 2);

		remove("hdmi_error", 3);

		expect(persistentNames()).toEqual(["no_internet"]);
	});
});
