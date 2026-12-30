import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { captureStatusSchema } from "@ceraui/cerastream";
import {
	captureSourceSchema,
	notificationsMessageSchema,
	type StreamSource,
} from "@ceraui/rpc/schemas";
import { getConfig } from "../modules/config.ts";
import {
	CAPTURE_STANDBY_LONG_NOTICE_MS,
	noteCaptureStatus,
	setCaptureResilienceDepsForTest,
} from "../modules/streaming/capture-resilience.ts";
import {
	reportActiveVideoSource,
	setLifecycleIndicatorDepsForTest,
} from "../modules/streaming/lifecycle-indicators.ts";
import {
	buildNotificationReplay,
	notificationBroadcast,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import * as websocket from "../modules/ui/websocket-server.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";

useScratchWorkingDirectory();

/**
 * The state table of `docs/agents/capture-events.md`: what each open page lists while
 * cameras are lost. A is the chosen camera, B the backup or the layout's second camera,
 * C one that nobody chose.
 */
const camera = (id: string, displayName: string) =>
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
		stableId: `usb:${displayName}`,
	});
const NUMBERS = { A: "video1", B: "video2", C: "video3" } as const;
type Camera = keyof typeof NUMBERS;
const NAMES = { A: "Osmo Pocket", B: "BRIO", C: "Cam Link" } as const;

const LOST = (name: Camera, activeCamera: Camera) => [
	"notifications.captureInputLost",
	{ name: NAMES[name], activeCamera: NAMES[activeCamera] },
];
const BLACK = ["notifications.captureStandby", undefined];
const LONG_BLACK = ["notifications.captureStandbyLong", undefined];
const UNNAMED = ["notifications.captureLost", undefined];
const SOURCE_LOST = ["notifications.activeSourceLost", undefined];

interface Row {
	/** Each camera by the number it is plugged in on. */
	readonly plugged: Partial<Record<string, Camera>>;
	readonly onAir: string;
	readonly live: readonly string[];
	readonly missing: readonly string[];
	readonly waits?: string;
	readonly layout?: true;
	/** CeraUI has no rows for the cameras, so nothing has a name. */
	readonly unlisted?: true;
	readonly minutes?: number;
	/** The state just before this one, instead of all cameras on air. */
	readonly after?: string;
	readonly notices: readonly unknown[];
}
const single = "passthrough_source_absent";
const layout = "composition_primary_absent";
const ROWS: Record<string, Row> = {
	"the only camera is lost": {
		plugged: {},
		onAir: "standby",
		live: [],
		missing: ["video1"],
		waits: single,
		notices: [BLACK],
	},
	"the picture has been black for ten minutes": {
		plugged: {},
		onAir: "standby",
		live: [],
		missing: ["video1"],
		waits: single,
		minutes: 10,
		notices: [LONG_BLACK],
	},
	"a backup covers for a passthrough camera": {
		plugged: { video2: "B" },
		onAir: "video2",
		live: ["video2"],
		missing: ["video1"],
		waits: single,
		notices: [LOST("A", "B")],
	},
	"a backup covers with a quality of its own": {
		plugged: { video2: "B" },
		onAir: "video2",
		live: ["video2"],
		missing: ["video1"],
		waits: "rate_adapted",
		notices: [LOST("A", "B")],
	},
	"the camera on air is not the first one open": {
		plugged: { video2: "B", video3: "C" },
		onAir: "video3",
		live: ["video2", "video3"],
		missing: ["video1"],
		notices: [LOST("A", "C")],
	},
	"a layout without its main camera": {
		plugged: { video2: "B" },
		onAir: "video2",
		live: ["video2"],
		missing: ["video1"],
		waits: layout,
		layout: true,
		notices: [LOST("A", "B")],
	},
	"a layout without its second camera": {
		plugged: { video1: "A" },
		onAir: "video1",
		live: ["video1"],
		missing: ["video2"],
		layout: true,
		notices: [LOST("B", "A")],
	},
	"a layout without both": {
		plugged: {},
		onAir: "standby",
		live: [],
		missing: ["video1", "video2"],
		waits: layout,
		layout: true,
		notices: [BLACK],
	},
	"a third camera covers for both of a layout": {
		plugged: { video3: "C" },
		onAir: "video3",
		live: ["video3"],
		missing: ["video1", "video2"],
		waits: layout,
		layout: true,
		notices: [LOST("A", "C"), LOST("B", "C")],
	},
	"a third camera covers once the main one of a layout is lost as well": {
		plugged: { video3: "C" },
		onAir: "video3",
		live: ["video3"],
		missing: ["video1", "video2"],
		waits: layout,
		layout: true,
		after: "a layout without its second camera",
		notices: [LOST("A", "C"), LOST("B", "C")],
	},
	"a third camera has taken the chosen one's place": {
		plugged: { video1: "C", video2: "B" },
		onAir: "video1",
		live: ["video1", "video2"],
		missing: [],
		notices: [SOURCE_LOST],
	},
	"the chosen camera is back, before passthrough is": {
		plugged: { video1: "A" },
		onAir: "video1",
		live: ["video1"],
		missing: [],
		waits: single,
		notices: [],
	},
	"nothing has a name": {
		plugged: { video2: "B" },
		onAir: "video2",
		live: ["video2"],
		missing: ["video1"],
		waits: single,
		unlisted: true,
		notices: [UNNAMED],
	},
};

/** Which notices stand says something, their order does not: a replaced one keeps its place. */
const sorted = (notices: readonly unknown[]) =>
	[...notices].sort((a, b) =>
		JSON.stringify(a).localeCompare(JSON.stringify(b)),
	);

/** Of another kind, so what happens to the cameras says nothing about it. */
const OTHER = ["notifications.noInternet", undefined];
/** All that a page can still list from before a restart of CeraUI. */
const BEFORE_RESTART = Object.entries({
	"capture-standby": BLACK,
	"capture-input-lost:video1": LOST("A", "B"),
	"capture-input-lost:video9": LOST("B", "A"),
	"capture-input-lost:unnamed": UNNAMED,
	"active-source-lost": SOURCE_LOST,
	no_internet: OTHER,
}).map(([name, [key, params]]) => ({
	name,
	key,
	params,
	type: "warning",
	msg: "From the last run.",
	is_dismissable: true,
	is_persistent: true,
	duration: 0,
	revision: 1,
	publisher: "the last run",
}));

/** The standing notices of one open page, folded as the page's own store does it. */
function page() {
	const listed = new Map<
		string,
		{ from: string | undefined; notice: unknown }
	>();
	return {
		receive(data: unknown) {
			const { show, remove, replay, publisher } =
				notificationsMessageSchema.parse(data);
			const { settled = [] } = data as { settled?: readonly string[] };
			const names = new Set(show?.map(({ name }) => name));
			if (replay)
				for (const [name, entry] of listed)
					if (entry.from && entry.from === publisher && !names.has(name))
						listed.delete(name);
			for (const { name, key, params, is_persistent, ...sent } of show ?? [])
				if (is_persistent)
					listed.set(name, { from: sent.publisher, notice: [key, params] });
			for (const { id } of remove ?? []) listed.delete(id);
			for (const [name, { from }] of listed)
				if (from !== publisher && settled.some((kind) => name.startsWith(kind)))
					listed.delete(name);
		},
		notices: () => sorted([...listed.values()].map(({ notice }) => notice)),
	};
}

const FIELDS = [
	"source",
	"source_stable_id",
	"selected_video_input",
	"composition",
	"last_seen_devices",
] as const;
let saved: Record<string, unknown>;
let sources: StreamSource[];
let now: number;
let timers: (() => void)[];
let open: Set<ReturnType<typeof page>>;
let sink: { mockRestore(): void };

beforeEach(() => {
	const config = getConfig();
	saved = Object.fromEntries(FIELDS.map((field) => [field, config[field]]));
	for (const field of FIELDS) delete config[field];
	config.source = NUMBERS.A;
	config.source_stable_id = `usb:${NAMES.A}`;
	now = 10_000;
	timers = [];
	open = new Set();
	sink = spyOn(websocket, "broadcastMsg").mockImplementation((type, data) => {
		if (type === "notification") for (const tab of open) tab.receive(data);
	});
	setLifecycleIndicatorDepsForTest({
		notify: notificationBroadcast,
		removeNotification: notificationRemove,
		emitEvent: () => undefined,
	});
	setCaptureResilienceDepsForTest({
		sources: () => sources,
		networkInput: () => false,
		emitEvent: () => undefined,
		now: () => now,
		setTimer: (callback) => timers.push(callback),
		clearTimer: () => {
			timers = [];
		},
		notify: notificationBroadcast,
		removeNotification: notificationRemove,
	});
});
afterEach(() => {
	stops();
	setCaptureResilienceDepsForTest(null);
	setLifecycleIndicatorDepsForTest(null);
	sink.mockRestore();
	Object.assign(getConfig(), saved);
});

/** The camera list, as the engine has it now. */
function lists({ plugged, unlisted }: Pick<Row, "plugged" | "unlisted">) {
	const rows = Object.entries(plugged).flatMap(([id, which]) =>
		which ? [camera(id, NAMES[which])] : [],
	);
	sources = unlisted ? [] : rows;
	reportActiveVideoSource({
		isStreaming: true,
		activeSourceId: `usb:${NAMES.A}`,
		presentSourceIds: rows.flatMap(({ stableId }) => stableId ?? []),
		engineListed: true,
	});
}
/** The engine's next status. */
function reports({ onAir, live, missing, waits }: Row) {
	noteCaptureStatus(
		captureStatusSchema.parse({
			state:
				onAir === "standby"
					? "standby"
					: missing.length > 0
						? "degraded"
						: "normal",
			live_inputs: live,
			degraded_inputs: missing.map((input_id) => ({ input_id })),
			failover_rate_policy: "retime",
			...(waits && {
				suspension: { kind: waits, since_ms: 1, resume_attempts: 0 },
			}),
		}),
		true,
		onAir,
	);
}
function stops() {
	noteCaptureStatus(undefined, false);
	reportActiveVideoSource({
		isStreaming: false,
		activeSourceId: undefined,
		presentSourceIds: [],
	});
}

describe.each(Object.entries(ROWS))("%s", (_, row) => {
	const everyone: Row = {
		plugged: { video1: "A", video2: "B", video3: "C" },
		onAir: "video1",
		live: ["video1", "video2", "video3"],
		missing: [],
		...(row.unlisted && { unlisted: true }),
		notices: [],
	};
	beforeEach(() => {
		if (row.layout)
			getConfig().composition = {
				layout: "pip-top-right",
				secondary_input_id: NUMBERS.B,
				secondary_stable_id: `usb:${NAMES.B}`,
			};
	});

	test.each([
		["the list", "the engine"],
		["the engine", "the list"],
	])("each page has the same notices when %s tells before %s", (first) => {
		const watching = page();
		const away = page();
		open.add(watching).add(away);
		lists(everyone);
		reports(everyone);
		expect(watching.notices()).toEqual([]);
		const before = row.after === undefined ? undefined : ROWS[row.after];
		if (before) {
			lists(before);
			reports(before);
			expect(watching.notices()).toEqual([...before.notices]);
		}

		// The connection of one page breaks before the loss.
		open.delete(away);
		const tells = [() => lists(row), () => reports(row)];
		for (const tell of first === "the list" ? tells : tells.reverse()) tell();
		if (row.minutes) {
			now += row.minutes * 60_000;
			expect(row.minutes * 60_000).toBe(CAPTURE_STANDBY_LONG_NOTICE_MS);
			for (const callback of timers.splice(0)) callback();
		}
		reports(row);
		lists(row);

		const reloaded = page();
		const second = page();
		const restarted = page();
		restarted.receive({ show: BEFORE_RESTART });
		for (const tab of [away, reloaded, second, restarted]) {
			tab.receive(buildNotificationReplay(true));
			open.add(tab);
		}
		const pages = { watching, away, reloaded, second, restarted };
		const shown = () =>
			Object.fromEntries(
				Object.entries(pages).map(([which, tab]) => [which, tab.notices()]),
			);
		const each = (notices: readonly unknown[]) => ({
			watching: notices,
			away: notices,
			reloaded: notices,
			second: notices,
			restarted: sorted([...notices, OTHER]),
		});
		const notices = sorted(row.notices);
		expect(shown()).toEqual(each(notices));
		// The heartbeat says the same again.
		reports(row);
		expect(shown()).toEqual(each(notices));

		lists(everyone);
		reports(everyone);
		expect(shown()).toEqual(each([]));
	});

	test("Stop leaves no notice on any page", () => {
		const watching = page();
		open.add(watching);
		lists(everyone);
		reports(everyone);
		lists(row);
		reports(row);
		stops();
		expect(watching.notices()).toEqual([]);
		const reloaded = page();
		reloaded.receive(buildNotificationReplay(true));
		expect(reloaded.notices()).toEqual([]);
		const restarted = page();
		restarted.receive({ show: BEFORE_RESTART });
		restarted.receive(buildNotificationReplay(true));
		expect(restarted.notices()).toEqual([OTHER]);
	});
});
