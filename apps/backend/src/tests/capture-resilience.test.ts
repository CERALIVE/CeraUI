import { afterEach, expect, spyOn, test } from "bun:test";
import {
	captureStatusSchema,
	SCHEMA_VERSION,
	statusEventSchema,
} from "@ceraui/cerastream";
import {
	captureSourceSchema,
	notificationsMessageSchema,
} from "@ceraui/rpc/schemas";
import { getConfig } from "../modules/config.ts";
import {
	clearCapabilitiesCache,
	getCapabilities,
} from "../modules/streaming/capabilities.ts";
import {
	CAPTURE_STANDBY_LONG_NOTICE_MS,
	noteCaptureStatus,
	setCaptureResilienceDepsForTest,
} from "../modules/streaming/capture-resilience.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import * as websocket from "../modules/ui/websocket-server.ts";

const sources = [
	["camera-a", "Osmo Pocket"],
	["camera-b", "HDMI Input"],
	["camera-c", "BRIO"],
].map(([id, displayName]) =>
	captureSourceSchema.parse({
		id,
		displayName,
		origin: "capture",
		kind: "hdmi",
		devicePath: id,
		pipelineId: "hdmi",
		modes: [],
		supportsAudio: false,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		audioKind: "none",
		available: true,
		previousIds: [`${id}-before-replug`],
	}),
);

function fixture(overrides: Record<string, unknown> = {}) {
	return captureStatusSchema.parse({
		state: "normal",
		live_inputs: ["camera-a", "camera-b"],
		degraded_inputs: [],
		failover_rate_policy: "retime",
		...overrides,
	});
}

function harness(network = false, selected: string | "saved" = "camera-a") {
	let now = 10_000;
	let next = 0;
	const timers = new Map<number, () => void>();
	const shown: Array<{
		name: string;
		msg: string;
		key: string | undefined;
		params: Record<string, unknown> | undefined;
		persistent: boolean;
	}> = [];
	const removed: string[] = [];
	const recorded: string[] = [];
	setCaptureResilienceDepsForTest({
		sources: () => sources,
		networkInput: () => network,
		...(selected === "saved" ? {} : { selectedInputs: () => [selected] }),
		now: () => now,
		setTimer: (fn) => {
			const id = ++next;
			timers.set(id, fn);
			return id;
		},
		clearTimer: (id) => {
			if (typeof id === "number") timers.delete(id);
		},
		notify: (
			name,
			_type,
			msg,
			_duration,
			persistent,
			_dismissable,
			_authed,
			key,
			params,
		) => {
			shown.push({ name, msg, key, params, persistent });
		},
		removeNotification: (name) => {
			removed.push(name);
		},
		emitEvent: (code) => {
			recorded.push(code);
		},
	});
	return {
		shown,
		removed,
		recorded,
		advance: (ms: number) => {
			now += ms;
		},
		fire: () => {
			for (const [id, fn] of [...timers]) {
				timers.delete(id);
				fn();
			}
		},
		pending: () => timers.size,
	};
}

afterEach(() => setCaptureResilienceDepsForTest(null));

test("standby raises and retracts from structured status, without a new engine action", () => {
	const h = harness();
	noteCaptureStatus(
		fixture({ state: "standby", live_inputs: [], standby_since_ms: 10_000 }),
		true,
	);
	expect(h.shown.map((n) => n.name)).toEqual(["capture-standby"]);
	expect(h.shown[0]?.persistent).toBe(true);
	noteCaptureStatus(fixture(), true);
	expect(h.removed).toEqual(["capture-standby"]);
	expect(h.pending()).toBe(0);
});

test("each lost camera has its own retractable id but only product names enter operator copy", () => {
	const h = harness();
	noteCaptureStatus(
		fixture({
			state: "degraded",
			live_inputs: ["camera-b"],
			degraded_inputs: [{ input_id: "camera-a" }],
			active_source: {
				input_id: "camera-b",
				width: 1920,
				height: 1080,
				framerate: 30,
				retimed: false,
				rescaled: false,
			},
		}),
		true,
	);
	expect(h.shown[0]).toMatchObject({
		name: "capture-input-lost:camera-a",
		params: { name: "Osmo Pocket", activeCamera: "HDMI Input" },
	});
	expect(h.shown[0]?.msg).not.toContain("camera-a");
	expect(h.shown[0]?.msg).not.toContain("camera-b");
	noteCaptureStatus(fixture(), true);
	expect(h.removed).toContain("capture-input-lost:camera-a");
});

test("unresolved device ids never leak into a notice", () => {
	const h = harness();
	noteCaptureStatus(
		fixture({
			state: "degraded",
			live_inputs: ["camera-b"],
			degraded_inputs: [{ input_id: "/dev/video9" }],
			active_source: {
				input_id: "camera-b",
				width: 1920,
				height: 1080,
				framerate: 30,
				retimed: false,
				rescaled: false,
			},
		}),
		true,
	);
	expect(h.shown.map((n) => n.name)).toEqual([]);
});

test("two lost cameras keep separate notice identities and recover independently", () => {
	const h = harness();
	noteCaptureStatus(
		fixture({ live_inputs: ["camera-a", "camera-b", "camera-c"] }),
		true,
	);
	const withThird = fixture({
		state: "degraded",
		live_inputs: ["camera-b"],
		degraded_inputs: [{ input_id: "camera-a" }, { input_id: "camera-c" }],
	});
	noteCaptureStatus(withThird, true);
	expect(h.shown.map((n) => n.name)).toEqual([
		"capture-input-lost:camera-a",
		"capture-input-lost:camera-c",
	]);
	noteCaptureStatus(
		fixture({
			state: "degraded",
			live_inputs: ["camera-b"],
			degraded_inputs: [{ input_id: "camera-c" }],
		}),
		true,
	);
	expect(h.removed).toContain("capture-input-lost:camera-a");
	expect(h.removed).not.toContain("capture-input-lost:camera-c");
});

test("long standby uses a fake clock and continuous-run deadline; recovery cancels it", () => {
	const h = harness();
	noteCaptureStatus(
		fixture({ state: "standby", live_inputs: [], standby_since_ms: 10_000 }),
		true,
	);
	h.advance(CAPTURE_STANDBY_LONG_NOTICE_MS - 1);
	noteCaptureStatus(
		fixture({ state: "standby", live_inputs: [], standby_since_ms: 10_000 }),
		true,
	);
	expect(h.shown.map((n) => n.name)).toEqual(["capture-standby"]);
	h.advance(1);
	h.fire();
	expect(h.shown.map((n) => n.name)).toEqual([
		"capture-standby",
		"capture-standby-long",
	]);
	expect(h.shown.map((n) => n.key)).toEqual([
		"notifications.captureStandby",
		"notifications.captureStandbyLong",
	]);
	noteCaptureStatus(fixture(), true);
	expect(h.removed).toContain("capture-standby-long");
	noteCaptureStatus(
		fixture({ state: "standby", live_inputs: [], standby_since_ms: 610_001 }),
		true,
	);
	expect(h.shown.filter((n) => n.name === "capture-standby-long")).toHaveLength(
		1,
	);
});

test("a stopped network input asks for a restart, never a camera return, even with cameras attached", () => {
	const h = harness(true);
	// A network session reports no capture block while its input is live.
	noteCaptureStatus(undefined, true);
	noteCaptureStatus(
		fixture({ state: "standby", live_inputs: [], standby_since_ms: 10_000 }),
		true,
	);
	expect(h.pending()).toBe(0);
	h.advance(CAPTURE_STANDBY_LONG_NOTICE_MS);
	noteCaptureStatus(
		fixture({ state: "standby", live_inputs: [], standby_since_ms: 10_000 }),
		true,
	);
	expect(h.shown.map(({ name, key }) => [name, key])).toEqual([
		["capture-standby", "notifications.networkInputStandby"],
	]);
	noteCaptureStatus(fixture(), true);
	expect(h.removed).toEqual(["capture-standby"]);
});

test("a network input that returns by itself never asks for a restart and gets the reminder", () => {
	const h = harness(true);
	const lost = fixture({
		state: "standby",
		live_inputs: [],
		standby_since_ms: 10_000,
		network_auto_resume: true,
	});
	noteCaptureStatus(lost, true);
	expect(h.pending()).toBe(1);
	h.advance(CAPTURE_STANDBY_LONG_NOTICE_MS);
	h.fire();
	noteCaptureStatus(lost, true);
	expect(h.shown.map(({ name, key }) => [name, key])).toEqual([
		["capture-standby", "notifications.networkInputReturns"],
		["capture-standby-long", "notifications.networkInputReturnsLong"],
	]);
	noteCaptureStatus(fixture(), true);
	expect(h.removed).toEqual(["capture-standby", "capture-standby-long"]);
	expect(h.pending()).toBe(0);
});

test("the standing notice and its reminder follow the engine's word when it changes", () => {
	const h = harness(true);
	const lost = (network_auto_resume: boolean) =>
		fixture({
			state: "standby",
			live_inputs: [],
			standby_since_ms: 10_000,
			network_auto_resume,
		});
	noteCaptureStatus(lost(false), true);
	expect(h.pending()).toBe(0);
	noteCaptureStatus(lost(true), true);
	noteCaptureStatus(lost(true), true);
	expect(h.pending()).toBe(1);
	noteCaptureStatus(lost(false), true);
	expect(h.pending()).toBe(0);
	expect(h.shown.map((n) => n.key)).toEqual([
		"notifications.networkInputStandby",
		"notifications.networkInputReturns",
		"notifications.networkInputStandby",
	]);
});

test("a wording that changes back at once still reaches an open tab", () => {
	// The real sender drops a repeated name within a second, so a stand-in proves nothing.
	const shown = new Map<string, string | undefined>();
	const sink = spyOn(websocket, "broadcastMsg").mockImplementation(
		(type, data) => {
			if (type !== "notification") return;
			const frame = notificationsMessageSchema.parse(data);
			for (const entry of frame.remove ?? []) shown.delete(entry.id);
			for (const entry of frame.show ?? []) shown.set(entry.name, entry.key);
		},
	);
	try {
		setCaptureResilienceDepsForTest({
			sources: () => sources,
			networkInput: () => true,
			now: () => 10_000,
			setTimer: () => 1,
			clearTimer: () => undefined,
			notify: notificationBroadcast,
			removeNotification: notificationRemove,
		});
		for (const network_auto_resume of [true, false, true]) {
			noteCaptureStatus(
				fixture({
					state: "standby",
					live_inputs: [],
					standby_since_ms: 10_000,
					network_auto_resume,
				}),
				true,
			);
		}
		expect(shown.get("capture-standby")).toBe(
			"notifications.networkInputReturns",
		);
		noteCaptureStatus(fixture(), true);
		expect([...shown.keys()]).toEqual([]);
	} finally {
		setCaptureResilienceDepsForTest(null);
		sink.mockRestore();
	}
});

test("a reminder that is already up follows the kind of standby", () => {
	const h = harness();
	const standby = (more: Record<string, unknown> = {}) =>
		fixture({
			state: "standby",
			live_inputs: [],
			standby_since_ms: 10_000,
			...more,
		});
	noteCaptureStatus(standby(), true);
	h.advance(CAPTURE_STANDBY_LONG_NOTICE_MS);
	h.fire();
	noteCaptureStatus(standby({ network_auto_resume: true }), true);
	noteCaptureStatus(standby({ network_auto_resume: true }), true);
	expect(
		h.shown
			.filter(({ name }) => name === "capture-standby-long")
			.map(({ key }) => key),
	).toEqual([
		"notifications.captureStandbyLong",
		"notifications.networkInputReturnsLong",
	]);
});

test("a backend restart during network standby raises the restart notice and Stop clears it", () => {
	const h = harness(true);
	h.advance(CAPTURE_STANDBY_LONG_NOTICE_MS);
	noteCaptureStatus(
		fixture({ state: "standby", live_inputs: [], standby_since_ms: 10_000 }),
		true,
	);
	expect(h.shown.map((n) => n.key)).toEqual([
		"notifications.networkInputStandby",
	]);
	noteCaptureStatus(undefined, false);
	expect(h.removed).toEqual(["capture-standby"]);
});

test("suspensions and rate adaptation each retract when their kind ends", () => {
	const h = harness();
	for (const [kind, name] of [
		["composition_primary_absent", "capture-composition-suspended"],
		["passthrough_source_absent", "capture-passthrough-suspended"],
		["rate_adapted", "capture-rate-adapted"],
	] as const) {
		noteCaptureStatus(
			fixture({ suspension: { kind, since_ms: 10_000, resume_attempts: 0 } }),
			true,
		);
		expect(h.shown[h.shown.length - 1]?.name).toBe(name);
		noteCaptureStatus(fixture(), true);
		expect(h.removed[h.removed.length - 1]).toBe(name);
	}
});

const active = (input_id: string) => ({
	input_id,
	width: 1920,
	height: 1080,
	framerate: 30,
	retimed: false,
	rescaled: false,
});

test("an HDMI input with nothing plugged in is never reported lost when another camera was selected", () => {
	const h = harness();
	// What a ROCK 5B+ reports for its whole stream with a USB camera selected.
	const frame = fixture({
		state: "degraded",
		live_inputs: ["camera-a", "camera-c"],
		degraded_inputs: [{ input_id: "camera-b", cause: "no_signal" }],
		active_source: active("camera-a"),
	});
	noteCaptureStatus(frame, true);
	noteCaptureStatus(frame, true);
	expect(h.shown).toEqual([]);
	expect(h.recorded).toEqual([]);
});

test.each([
	["another camera", "camera-a"],
	["only a kind of source", "hdmi"],
])(
	"with %s selected, a backup that had been live warns when it drops and an empty input does not",
	(_, selected) => {
		const h = harness(false, selected);
		const empty = { input_id: "camera-c", cause: "no_signal" };
		const bothLive = fixture({
			state: "degraded",
			degraded_inputs: [empty],
			active_source: active("camera-a"),
		});
		noteCaptureStatus(bothLive, true);
		expect(h.shown).toEqual([]);
		noteCaptureStatus(
			fixture({
				state: "degraded",
				live_inputs: ["camera-a"],
				degraded_inputs: [empty, { input_id: "camera-b", cause: "no_signal" }],
				active_source: active("camera-a"),
			}),
			true,
		);
		expect(h.shown.map((n) => n.params)).toEqual([
			{ name: "HDMI Input", activeCamera: "Osmo Pocket" },
		]);
		expect(h.recorded).toEqual(["capture_input_lost"]);
		noteCaptureStatus(bothLive, true);
		expect(h.removed).toEqual(["capture-input-lost:camera-b"]);
	},
);

test.each([
	["source", { source: "camera-b" }],
	["capture input", { source: "hdmi", selected_video_input: "camera-b" }],
	[
		"second camera",
		{
			source: "camera-a",
			composition: { layout: "pip-top-right", secondary_input_id: "camera-b" },
		},
	],
] as const)(
	"the saved %s warns even if this process never saw it live",
	(_, saved) => {
		const config = getConfig();
		const { source, selected_video_input, composition } = config;
		try {
			Object.assign(config, saved);
			const h = harness(false, "saved");
			noteCaptureStatus(
				fixture({
					state: "degraded",
					live_inputs: ["camera-c"],
					degraded_inputs: [{ input_id: "camera-b" }],
				}),
				true,
			);
			expect(h.shown.map((n) => n.params?.name)).toEqual(["HDMI Input"]);
		} finally {
			Object.assign(config, { source, selected_video_input, composition });
		}
	},
);

test("a selected camera still warns under the id it had before a replug", () => {
	const h = harness();
	noteCaptureStatus(
		fixture({
			state: "degraded",
			live_inputs: ["camera-b"],
			degraded_inputs: [{ input_id: "camera-a-before-replug" }],
			active_source: active("camera-b"),
		}),
		true,
	);
	expect(h.shown.map((n) => n.params?.name)).toEqual(["Osmo Pocket"]);
});

test("an input that was live in the last stream is not lost in a new one it never joined", () => {
	const h = harness();
	noteCaptureStatus(fixture(), true);
	noteCaptureStatus(undefined, false);
	noteCaptureStatus(
		fixture({
			state: "degraded",
			live_inputs: ["camera-a"],
			degraded_inputs: [{ input_id: "camera-b", cause: "no_signal" }],
		}),
		true,
	);
	expect(h.shown).toEqual([]);
});

test("the notice names the camera that carries the stream now", () => {
	const h = harness();
	for (const carrying of ["camera-b", "camera-c", "camera-c"])
		noteCaptureStatus(
			fixture({
				state: "degraded",
				live_inputs: [carrying],
				degraded_inputs: [{ input_id: "camera-a" }],
			}),
			true,
		);
	expect(h.shown.map((n) => n.params?.activeCamera)).toEqual([
		"HDMI Input",
		"BRIO",
	]);
});

test.each([
	["composition_primary_absent", "capture-composition-suspended"],
	["passthrough_source_absent", "capture-passthrough-suspended"],
	["rate_adapted", "capture-rate-adapted"],
])(
	"while viewers see black, %s adds no notice of its own to the standby one",
	(kind, name) => {
		const h = harness();
		const suspension = { kind, since_ms: 10_000, resume_attempts: 0 };
		const black = fixture({
			state: "standby",
			live_inputs: [],
			degraded_inputs: [{ input_id: "camera-a" }, { input_id: "camera-b" }],
			suspension,
		});
		noteCaptureStatus(black, true);
		expect(h.shown.map((n) => n.name)).toEqual(["capture-standby"]);
		noteCaptureStatus(
			fixture({
				state: "degraded",
				live_inputs: ["camera-b"],
				degraded_inputs: [{ input_id: "camera-a" }],
				active_source: active("camera-b"),
				suspension,
			}),
			true,
		);
		expect(h.removed).toEqual(["capture-standby"]);
		expect(h.shown.slice(1).map((n) => n.name)).toEqual([
			"capture-input-lost:camera-a",
			name,
		]);
		noteCaptureStatus(black, true);
		expect(h.removed.slice(1)).toEqual(["capture-input-lost:camera-a", name]);
		expect(h.shown.slice(3).map((n) => n.name)).toEqual(["capture-standby"]);
	},
);

test("after a passthrough loss, a backup is announced only while another camera is on air", async () => {
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: {
				platform: {
					supports_h265: true,
					hardware_accelerated: true,
					max_resolution: "1080p",
				},
				encoder: {
					codecs: ["h264"],
					bitrate_range: { min: 500, max: 8000, unit: "kbps" },
				},
				sources: [],
				features: ["capture-standby"],
			},
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	const standing = new Set<string>();
	let change = Promise.withResolvers<void>();
	setCaptureResilienceDepsForTest({
		sources: () => sources,
		networkInput: () => false,
		selectedInputs: () => ["camera-a"],
		now: () => 10_000,
		setTimer: () => 1,
		clearTimer: () => undefined,
		notify: (name) => {
			standing.add(name);
			change.resolve();
		},
		removeNotification: (name) => {
			standing.delete(name);
			change.resolve();
		},
		emitEvent: () => undefined,
	});
	const backend = new CerastreamBackend({
		bridge: {
			notify: () => {},
			notificationExists: () => false,
			removeNotification: () => {},
			broadcastStatus: () => {},
			broadcastBuffering: () => {},
		},
		onEngineStatus: () => {},
	});
	let seq = 0;
	// No `active_source`: the engine leaves it out when the stream has no set size.
	const frame = async (
		active_input: string,
		capture: Record<string, unknown>,
	) => {
		change = Promise.withResolvers<void>();
		seq += 1;
		backend.handleEvent(
			statusEventSchema.parse({
				type: "status",
				seq,
				state: "streaming",
				streaming: true,
				active_encode: {
					codec: "h264",
					resolution: "1920x1080",
					framerate: 30,
					active_input,
					capture: fixture({
						suspension: {
							kind: "passthrough_source_absent",
							since_ms: 10_000,
							resume_attempts: 0,
						},
						...capture,
					}),
				},
			}),
		);
		await change.promise;
		return [...standing];
	};
	try {
		// The only camera is unplugged.
		expect(
			await frame("standby", {
				state: "standby",
				live_inputs: [],
				degraded_inputs: [{ input_id: "camera-a" }],
			}),
		).toEqual(["capture-standby"]);
		// It is back, encoded until passthrough resumes.
		expect(await frame("camera-a", { live_inputs: ["camera-a"] })).toEqual([]);
		// Unplugged again, now with a backup.
		expect(
			await frame("camera-b", {
				state: "degraded",
				live_inputs: ["camera-b"],
				degraded_inputs: [{ input_id: "camera-a" }],
			}),
		).toEqual(["capture-input-lost:camera-a", "capture-passthrough-suspended"]);
		// Back on air. An empty HDMI input keeps the state degraded for the whole stream.
		expect(
			await frame("camera-a", {
				state: "degraded",
				degraded_inputs: [{ input_id: "camera-c", cause: "no_signal" }],
			}),
		).toEqual([]);
	} finally {
		clearCapabilitiesCache();
	}
});
