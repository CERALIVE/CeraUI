import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ActiveEncode } from "@ceraui/cerastream";
import { call } from "@orpc/server";
import { getConfig, getConfigFilePath, saveConfig } from "../modules/config.ts";
import { setMockActiveEncodeProvider } from "../modules/streaming/active-encode-status.ts";
import {
	clearArmedStreamMarker,
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
	pinnedLaunchedAudio,
	writeArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import { cerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	applyObservedEngineDevices,
	broadcastSources,
	refreshSourcesForHotplug,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { resolveLaunchComposition } from "../modules/streaming/streamloop/launch-config.ts";
import { buildInitialStatus } from "../rpc/procedures/status.procedure.ts";
import { switchInputProcedure } from "../rpc/procedures/streaming.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import { useConfigClient } from "./helpers/config-client.ts";
import { engineDevice, OSMO_MODES } from "./helpers/dual-mode-camera.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";
import { usbSockets } from "./helpers/usb-sockets.ts";

/**
 * A layout of A, its main camera, and B. C covers while both are away, and D is one that
 * nobody chose. A camera can come back under another number, and the engine has it before
 * CeraUI's list does. The stubbed engine keeps cerastream's rules: a camera it lost comes
 * back as itself under any number, any other one gets the place of a lost one with its
 * number, and Switch to the second camera of a waiting layout swaps the pair, while any
 * other one ends the layout.
 */
useScratchWorkingDirectory();
useConfigClient();

const PORTS = { A: "5-1", B: "5-2", C: "5-3", D: "5-4" } as const;
type Camera = keyof typeof PORTS;
type Plugged = Partial<Record<Camera, string>>;
type Pair = `${Camera}/${Camera}`;
const HOME = { A: "video1", B: "video2", C: "video3" } as const;
const path = (camera: Camera) => `platform/fc880000.usb/usb5/${PORTS[camera]}`;
const entries = (plugged: Plugged) =>
	Object.entries(plugged) as [Camera, string][];
const previousLaunch = pinnedLaunchedAudio();

let sockets: ReturnType<typeof usbSockets>;
let plugged: Plugged;
/** The number that each camera had last. */
let numbers: Plugged;
let sent: string[];
/** What the engine proves of its program besides the picture. Undefined: nothing now. */
let program: { sessionId?: string } | undefined;
let report: Partial<ActiveEncode>;
let onAir: Camera;
let layout: Pair | undefined;
/** What happens after the engine has switched and before CeraUI hears of it. */
let beforeAnswer: () => void;
let stubs: { mockRestore(): void }[];

/**
 * The kernel and the engine have it at once. The kernel has no number for the `held` ones:
 * the engine has them open.
 */
function plug(next: Plugged, held: readonly Camera[] = []): void {
	plugged = next;
	numbers = { ...numbers, ...next };
	sockets.plug(
		entries(next).map(([camera]) => path(camera)),
		entries(next)
			.filter(([camera]) => !held.includes(camera))
			.map(([camera, number]) => [path(camera), number] as const),
	);
}

const rowsOf = (rows: Plugged) =>
	entries(rows).map(([camera, number]) =>
		engineDevice(
			number,
			"uvc_h264",
			OSMO_MODES,
			camera,
			`usb:${camera}`,
			PORTS[camera],
		),
	);

/** CeraUI's list, which can still have the cameras that were there before. */
function list(rows: Plugged = plugged): void {
	applyObservedEngineDevices(rowsOf(rows));
	broadcastSources();
}

const cameraAt = (number: string | undefined): Camera | undefined =>
	entries(plugged).find(([, at]) => at === number)?.[0];

const waits = (): boolean => layout !== undefined && !layout.startsWith(onAir);

/** The camera in the second place of the layout. */
function secondCamera(): Camera | undefined {
	const [main, second] = (layout?.split("/") ?? []) as Camera[];
	if (second === undefined || plugged[second]) return second;
	const taker = cameraAt(numbers[second]);
	return taker === main ? second : (taker ?? second);
}

const targets = () =>
	Object.values(plugged).map((input_id) => ({
		input_id,
		kind: "capture" as const,
	}));

const capture = (): NonNullable<ActiveEncode["capture"]> => ({
	state: "degraded",
	live_inputs: Object.values(plugged),
	degraded_inputs: [],
	failover_rate_policy: "retime",
	...(waits() && {
		suspension: {
			kind: "composition_primary_absent",
			since_ms: 1,
			resume_attempts: 0,
		},
	}),
});

const encode = (): ActiveEncode => ({
	codec: "h264",
	resolution: "1920x1080",
	framerate: 30,
	passthrough: false,
	pipeline_playing: true,
	active_input: plugged[onAir] ?? "standby",
	switch_targets: targets(),
	capture: capture(),
	...report,
});

const press = async (camera: Camera): Promise<boolean> => {
	const answer = await call(
		switchInputProcedure,
		{ input_id: plugged[camera] ?? "" },
		{ context: makeRpcContext() },
	);
	return answer.success;
};

function start(): void {
	const { source, source_stable_id, selected_video_input, composition } =
		getConfig();
	pinLaunchedAudio({
		pipeline: "libuvch264",
		source,
		source_stable_id,
		selected_video_input,
		composition,
		asrc: undefined,
		audio_inputs: undefined,
		acodec: undefined,
		audio_backend: undefined,
		delay: undefined,
	});
	updateStatus(true);
}

interface Saved {
	readonly source_stable_id?: string;
	readonly composition?: { readonly secondary_stable_id?: string };
}
/** The identities in the settings, in the settings on disk, and in what a restart runs. */
async function records(): Promise<string[]> {
	const saved: (Saved | undefined)[] = [
		getConfig(),
		JSON.parse(await Bun.file(getConfigFilePath()).text()),
		pinnedLaunchedAudio(),
	];
	return saved.map((record) =>
		[record?.source_stable_id, record?.composition?.secondary_stable_id]
			.map((id) => id?.replace("usb:", "") ?? "nobody")
			.join("/"),
	);
}

/**
 * What holds after every press: one camera is never both, A leaves only for one that the
 * operator switched to, and success means that what is on air is saved.
 */
async function expectSound(pressed: Camera, isApplied: boolean): Promise<void> {
	const [saved, ...others] = await records();
	const [main, second] = saved?.split("/") ?? [];
	expect(others).toEqual([saved, saved]);
	expect(main).not.toBe(second);
	if (layout !== undefined || pressed !== "D") expect(saved).toContain("A");
	if (!isApplied) return;
	expect(main).toBe(onAir);
	if (layout !== undefined) expect(saved).toBe(layout);
}
async function pressSoundly(camera: Camera): Promise<boolean> {
	const isApplied = await press(camera);
	await expectSound(camera, isApplied);
	return isApplied;
}

beforeEach(async () => {
	sockets = usbSockets();
	beforeAnswer = () => undefined;
	sent = [];
	program = { sessionId: "running-stream" };
	report = {};
	numbers = {};
	plug(HOME);
	list();
	Object.assign(getConfig(), {
		source: "video1",
		source_stable_id: "usb:A",
		selected_video_input: "video1",
		pipeline: "libuvch264",
		composition: {
			layout: "pip-bottom-left",
			alpha: 0.5,
			secondary_input_id: "video2",
			secondary_stable_id: "usb:B",
		},
	});
	saveConfig();
	start();
	layout = "A/B";
	onAir = "C";
	stubs = [
		spyOn(cerastreamBackend, "liveProgram").mockImplementation(
			() => program && { encode: encode(), ...program },
		),
		spyOn(cerastreamBackend, "listSwitchTargets").mockImplementation(
			async () => ({
				active_input: plugged[onAir] ?? "standby",
				switch_targets: targets(),
			}),
		),
		spyOn(cerastreamBackend, "switchInput").mockImplementation(
			async ({ input_id }) => {
				const camera = cameraAt(input_id);
				if (camera === undefined) throw new Error("No such camera");
				sent.push(input_id);
				layout =
					waits() && camera === secondCamera()
						? (`${camera}/${layout?.[0]}` as Pair)
						: undefined;
				onAir = camera;
				beforeAnswer();
				return { active_input: input_id, mode: "manual" };
			},
		),
	];
});

afterEach(() => {
	for (const stub of stubs) stub.mockRestore();
	setMockActiveEncodeProvider(null);
	updateStatus(false);
	pinLaunchedAudio(previousLaunch);
	clearArmedStreamMarker();
	resetEngineDeviceCache();
	sockets.close();
});

/** Where the camera is when the operator presses, and what the list has on that number. */
const RETURNS: [string, Camera, string, Plugged][] = [
	["B under its old number", "B", "video2", { C: "video3" }],
	["B, which the list never missed", "B", "video2", HOME],
	["B under a new number", "B", "video4", { C: "video3" }],
	["B under a number that was D's", "B", "video4", { ...HOME, D: "video4" }],
	["B under A's old number", "B", "video1", { C: "video3" }],
	["B where the list still has A", "B", "video1", HOME],
	["A under its old number", "A", "video1", { C: "video3" }],
	["A under a new number", "A", "video4", { C: "video3" }],
	["A where the list still has B", "A", "video2", HOME],
	["D, plugged in just now", "D", "video4", { C: "video3" }],
	["D where the list still has B", "D", "video2", HOME],
	["D where the list still has A", "D", "video1", HOME],
];
const after = (camera: Camera, number: string): Pair =>
	camera === "D" && number === HOME.B
		? "D/A"
		: ({ A: "A/B", B: "B/A", C: "C/B", D: "D/B" } as const)[camera];
const LISTS = ["before the press", "before the answer", "later", "never"];
const PRESSES = ["once", "again before and after the list"];
const cases = RETURNS.flatMap(([name, camera, number, before]) =>
	LISTS.flatMap((listed) =>
		PRESSES.flatMap((pressed) =>
			(listed === "later" ? ["with a Stop before it", "live"] : ["live"]).map(
				(stream) => ({
					title: `${name}, listed ${listed}, pressed ${pressed}, ${stream}`,
					camera,
					number,
					before,
					listed,
					pressAgain: pressed !== "once",
					isDropped: stream !== "live",
				}),
			),
		),
	),
);

/** Stop, and what the next Start opens once every camera is back, under new numbers. */
function nextStart(): string {
	updateStatus(false);
	plug({ A: "video7", B: "video6", C: "video3", D: "video5" });
	list();
	const { composition, source } = getConfig();
	if (composition === undefined) throw new Error("The layout is gone");
	const second = resolveLaunchComposition(composition, source);
	return `${cameraAt(source)}/${cameraAt(second?.secondary_input_id)}`;
}

describe("a switch while C covers is made only when it can be saved at once", () => {
	for (const row of cases)
		test(row.title, async () => {
			const { camera, number, before, listed, pressAgain, isDropped } = row;
			plug({ C: "video3", ...(before.D && { D: before.D }) });
			list(before);
			plug({ C: "video3", [camera]: number });

			const isListed = before[camera] === number;
			if (listed === "before the press") list();
			if (listed === "before the answer") beforeAnswer = () => list();
			let isApplied = await pressSoundly(camera);
			expect(isApplied).toBe(isListed || listed === "before the press");
			expect(sent).toHaveLength(isApplied ? 1 : 0);
			if (listed === "before the answer") list();
			if (pressAgain) isApplied = await pressSoundly(camera);
			if (isDropped) updateStatus(false);
			if (listed === "later") list();
			if (pressAgain && !isDropped) isApplied = await pressSoundly(camera);

			expect(sent).toHaveLength(isApplied ? 1 : 0);
			const expected = isApplied ? after(camera, number) : "A/B";
			expect(await records()).toEqual([expected, expected, expected]);
			expect(nextStart()).toBe(expected);
		});
});

describe("the camera on air", () => {
	/** Whether its Switch can be pressed. Undefined when it has none. */
	const offer = (): unknown =>
		Object(Reflect.get(buildInitialStatus().status, "layout_switch"))[
			plugged[onAir] ?? ""
		];

	test.each([
		["its old number", "video2"],
		["a new number", "video4"],
		["A's old number", "video1"],
	])("swaps when B covers under %s and is listed", async (_, number) => {
		plug({ C: "video3", B: number });
		onAir = "B";
		list({ C: "video3" });
		expect(offer()).toBe(false);
		expect(await pressSoundly("B")).toBe(false);

		list();
		expect(offer()).toBe(true);
		expect(await pressSoundly("B")).toBe(true);
		expect(await pressSoundly("B")).toBe(true);
		expect(sent).toEqual([number]);
		expect(await records()).toEqual(["B/A", "B/A", "B/A"]);
		expect(nextStart()).toBe("B/A");
	});

	const cover = () => {
		plug({ B: "video2" });
		onAir = "B";
		list();
	};

	test.each<[string, () => void]>([
		[
			"an engine that would end the layout",
			() => {
				program = {};
			},
		],
		[
			"a passthrough stream, which cannot switch",
			() => {
				report = { passthrough: true, switch_targets: [] };
			},
		],
		[
			"a picture that is changing by itself",
			() => {
				const transition = { kind: "resume", since_ms: 2 } as const;
				report = { capture: { ...capture(), transition } };
			},
		],
		[
			"a third camera that covers for both",
			() => {
				plug({ C: "video3" });
				onAir = "C";
				list();
			},
		],
		["a black picture", () => plug({})],
		["a stream whose pair nobody knows", () => pinLaunchedAudio(undefined)],
		[
			"a layout that waits for its second camera",
			() => {
				plug({ A: "video1" });
				onAir = "A";
				list();
			},
		],
	])("has no Switch for %s", (_, arrange) => {
		cover();
		expect(offer()).toBe(true);
		arrange();
		expect(offer()).toBeUndefined();
	});

	test("is swapped once when two tabs press at the same time", async () => {
		cover();
		const answers = await Promise.all([press("B"), press("B")]);
		expect(answers.filter(Boolean)).toHaveLength(1);
		expect(sent).toHaveLength(1);
		await expectSound("B", true);
	});

	test.each<[string, Plugged]>([
		["loses it", {}],
		["has another one on its number", { D: "video2" }],
	])("is saved when the list %s before the engine answers", async (_, rows) => {
		cover();
		beforeAnswer = () => list(rows);
		expect(await pressSoundly("B")).toBe(true);
		expect(await pressSoundly("B")).toBe(true);
		expect(sent).toHaveLength(1);
	});

	test("keeps the layout after an answer that never came", async () => {
		cover();
		beforeAnswer = () => {
			throw new Error("The connection to the engine is lost.");
		};
		for (const _ of ["first", "second"])
			expect(await pressSoundly("B")).toBe(false);
		expect(sent).toHaveLength(1);
		expect(layout).toBe("B/A");
	});

	test("keeps the swapped layout after a restart of CeraUI", async () => {
		cover();
		const bootId = defaultArmedStreamMarkerDeps.readBootId();
		if (bootId === undefined) throw new Error("Missing test boot ID");
		const { source, source_stable_id, composition } = getConfig();
		const config = { source, source_stable_id, composition };
		writeArmedStreamMarker({ armedAt: 1, bootId, config });
		expect(await press("B")).toBe(true);
		pinLaunchedAudio(undefined);
		expect(await press("B")).toBe(true);
		expect(sent).toHaveLength(1);
		expect(layout).toBe("B/A");
	});

	test("is not swapped when nobody knows what the stream runs", async () => {
		cover();
		pinLaunchedAudio(undefined);
		expect(await press("B")).toBe(false);
		expect(sent).toEqual([]);
	});

	test("is not taken for B because the list still has B on its number", async () => {
		plug({ C: "video2" });
		list(HOME);
		expect(offer()).toBe(false);
		expect(await pressSoundly("C")).toBe(false);
		list();
		expect(offer()).toBeUndefined();
	});

	test("is not taken for A because the list still has A on its number", async () => {
		plug({ C: "video3", B: "video1" }, ["B"]);
		onAir = "B";
		list(HOME);
		expect(offer()).toBe(false);
		expect(await pressSoundly("B")).toBe(false);
	});

	test.each([undefined, "unplugged:video1"])(
		"has no Switch when the identity of the main camera is %p",
		async (source_stable_id) => {
			getConfig().source_stable_id = source_stable_id;
			start();
			plug({ B: "video2" });
			onAir = "B";
			list();
			expect(offer()).toBeUndefined();
			expect(await press("B")).toBe(false);
			expect(sent).toEqual([]);
		},
	);

	test("cannot swap with A once another camera has the place of A", async () => {
		plug({ B: "video2", D: "video1" });
		onAir = "B";
		list();
		expect(offer()).toBe(false);
		expect(await pressSoundly("B")).toBe(false);
	});

	test("cannot swap while a plugged in camera is still to be listed", async () => {
		plug({ B: "video2" });
		onAir = "B";
		list();
		expect(offer()).toBe(true);
		plug({ B: "video2", D: "video4" });
		const asked = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		const refreshed = refreshSourcesForHotplug(rowsOf(plugged), {
			fetchEngineDevices: async () => {
				asked.resolve();
				await answer.promise;
				return { devices: rowsOf(plugged) };
			},
		});
		await asked.promise;
		expect(offer()).toBe(false);
		expect(await pressSoundly("B")).toBe(false);
		answer.resolve();
		await refreshed;
		expect(offer()).toBe(true);
	});
});

test.each(["B", "C"] as const)(
	"nothing is switched while %s covers and the program is not proven",
	async (covering) => {
		plug({ C: "video3", B: "video2" });
		onAir = covering;
		list();
		setMockActiveEncodeProvider(encode);
		program = undefined;
		expect(await pressSoundly("B")).toBe(false);
		expect(sent).toEqual([]);
	},
);

describe("B, back in the engine before the list has it", () => {
	beforeEach(() => {
		plug({ C: "video3" });
		list();
		plug({ C: "video3", B: "video4" }, ["B"]);
	});

	test("is not saved as the next one on its number", async () => {
		expect(await pressSoundly("B")).toBe(false);
		plug({ C: "video3", D: "video4" }, ["D"]);
		list();
		expect(await records()).toEqual(["A/B", "A/B", "A/B"]);

		plug({ C: "video3", B: "video4" }, ["B"]);
		expect(await pressSoundly("B")).toBe(false);
		expect(sent).toEqual([]);
	});

	test("does not keep later switches from being saved", async () => {
		for (const camera of ["B", "C", "B"] as const)
			expect(await pressSoundly(camera)).toBe(false);
		list();
		for (const [camera, saved] of [
			["B", "B/A"],
			["C", "C/A"],
			["B", "B/A"],
		] as const) {
			expect(await pressSoundly(camera)).toBe(true);
			expect(await records()).toEqual([saved, saved, saved]);
		}
	});

	test("is not reported as switched to and then lost by a Stop", async () => {
		expect(await pressSoundly("B")).toBe(false);
		expect(nextStart()).toBe("A/B");
	});

	test("is still the main one after a Stop right after its Switch", async () => {
		list();
		expect(await pressSoundly("B")).toBe(true);
		expect(nextStart()).toBe("B/A");
	});

	test("is not saved when the stream ends before the engine answers", async () => {
		list();
		beforeAnswer = () => {
			updateStatus(false);
			pinLaunchedAudio(undefined);
		};
		expect(await press("B")).toBe(false);
		expect((await records()).slice(0, 2)).toEqual(["A/B", "A/B"]);
	});
});

test("an unchosen camera gets the place of B also under a number that B had later", async () => {
	plug({ ...HOME, B: "video5" });
	list();
	plug({ C: "video3", D: "video5" });
	list();
	expect(await pressSoundly("D")).toBe(true);
	expect(await records()).toEqual(["D/A", "D/A", "D/A"]);
});

test("a second camera saved for the next Start does not become both", async () => {
	const config = getConfig();
	if (config.composition === undefined) throw new Error("No layout");
	config.composition = { ...config.composition, secondary_stable_id: "usb:D" };
	plug({ C: "video3", D: "video4" });
	list();
	expect(await pressSoundly("D")).toBe(true);
	expect(await records()).toEqual(["D/B", "D/B", "D/B"]);
});
