import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ActiveEncode } from "@ceraui/cerastream";
import { call } from "@orpc/server";
import { getConfig, getConfigFilePath } from "../modules/config.ts";
import {
	clearArmedStreamMarker,
	pinLaunchedAudio,
	pinnedLaunchedAudio,
} from "../modules/streaming/armed-stream-marker.ts";
import { cerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { getLayoutSwapInput } from "../modules/streaming/layout-swap.ts";
import {
	applyObservedEngineDevices,
	broadcastSources,
	noteSourceSelectionWrite,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { resolveLaunchComposition } from "../modules/streaming/streamloop/launch-config.ts";
import { switchInputProcedure } from "../rpc/procedures/streaming.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import { useConfigClient } from "./helpers/config-client.ts";
import { engineDevice, OSMO_MODES } from "./helpers/dual-mode-camera.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";
import { usbSockets } from "./helpers/usb-sockets.ts";

/**
 * A layout of A, its main camera, and B. C covers while both are away, and D is one that
 * nobody chose. A camera can come back under another number, and the engine has it before
 * CeraUI's list does. The stubbed engine knows its cameras by identity, as cerastream does:
 * Switch to the second camera of the layout swaps the pair, any other one ends the layout.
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
let onAir: Camera;
let layout: Pair | undefined;
/** What happens after the engine has switched and before CeraUI hears of it. */
let beforeAnswer: () => void;
let stubs: { mockRestore(): void }[];

/** The kernel and the engine have it at once. */
function plug(next: Plugged): void {
	plugged = next;
	sockets.plug(
		entries(next).map(([camera]) => path(camera)),
		entries(next).map(([camera, number]) => [path(camera), number] as const),
	);
}

/** CeraUI's list, which can still have the cameras that were there before. */
function list(rows: Plugged = plugged): void {
	applyObservedEngineDevices(
		entries(rows).map(([camera, number]) =>
			engineDevice(
				number,
				"uvc_h264",
				OSMO_MODES,
				camera,
				`usb:${camera}`,
				PORTS[camera],
			),
		),
	);
	broadcastSources();
}

const cameraAt = (number: string | undefined): Camera | undefined =>
	entries(plugged).find(([, at]) => at === number)?.[0];

const press = (camera: Camera) =>
	call(
		switchInputProcedure,
		{ input_id: plugged[camera] ?? "" },
		{ context: makeRpcContext() },
	);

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
	source?: string;
	source_stable_id?: string;
	composition?: { secondary_input_id: string; secondary_stable_id?: string };
}
/** Which cameras a record means. One without an identity means the one on its number. */
function pairOf({ source, source_stable_id, composition }: Saved): string {
	const camera = (number?: string, stableId?: string) =>
		stableId?.slice("usb:".length) ?? cameraAt(number) ?? "nobody";
	return `${camera(source, source_stable_id)}/${camera(
		composition?.secondary_input_id,
		composition?.secondary_stable_id,
	)}`;
}
/** The settings, the settings on disk, and what a restart after a crash launches. */
const records = async (): Promise<string[]> =>
	[
		getConfig(),
		JSON.parse(await Bun.file(getConfigFilePath()).text()),
		pinnedLaunchedAudio() ?? {},
	].map((record) => pairOf(record as Saved));

/** One camera is never both, and A leaves only for one the operator switched to. */
async function expectSound(chosen: Camera): Promise<void> {
	for (const record of await records()) {
		const [main, second] = record.split("/");
		expect(main).not.toBe(second);
		if (chosen === "A" || chosen === "B") expect(record).toContain("A");
	}
}

beforeEach(async () => {
	sockets = usbSockets();
	beforeAnswer = () => undefined;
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
	start();
	layout = "A/B";
	onAir = "C";
	stubs = [
		spyOn(cerastreamBackend, "liveProgram").mockImplementation(() => ({
			encode: {
				active_input: plugged[onAir],
				switch_targets: Object.values(plugged).map((input_id) => ({
					input_id,
					kind: "capture",
				})),
				capture: {
					...(layout?.startsWith(onAir) === false && {
						suspension: { kind: "composition_primary_absent" },
					}),
				},
			} as unknown as ActiveEncode,
			sessionId: "running-stream",
		})),
		spyOn(cerastreamBackend, "listSwitchTargets").mockImplementation(
			async () => ({
				active_input: plugged[onAir] ?? "standby",
				switch_targets: Object.values(plugged).map((input_id) => ({
					input_id,
					kind: "capture" as const,
				})),
			}),
		),
		spyOn(cerastreamBackend, "switchInput").mockImplementation(
			async ({ input_id }) => {
				const camera = cameraAt(input_id);
				if (camera === undefined) throw new Error("No such camera");
				const [main, second] = (layout?.split("/") ?? []) as Camera[];
				layout = camera === second ? `${camera}/${main ?? "A"}` : undefined;
				onAir = camera;
				beforeAnswer();
				return { active_input: input_id, mode: "manual" };
			},
		),
	];
});

afterEach(() => {
	for (const stub of stubs) stub.mockRestore();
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
const AFTER = { A: "A/B", B: "B/A", C: "C/B", D: "D/B" } as const;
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

/** Stop, and Start with what is saved. */
async function restart(): Promise<void> {
	updateStatus(false);
	start();
	const [main] = (await records())[0]?.split("/") ?? [];
	layout = undefined;
	onAir = main as Camera;
}

/** What the next Start opens once every camera is back, B under yet another number. */
function nextStart(more: Plugged = {}): string {
	updateStatus(false);
	plug({ ...HOME, ...more, B: "video6" });
	list();
	const { composition, source } = getConfig();
	if (composition === undefined) throw new Error("The layout is gone");
	const second = resolveLaunchComposition(composition, source);
	return `${cameraAt(source)}/${cameraAt(second?.secondary_input_id)}`;
}

describe("a switch while C covers saves the pair that the engine has", () => {
	for (const row of cases)
		test(row.title, async () => {
			const { camera, number, before, listed, pressAgain, isDropped } = row;
			plug({ C: "video3", ...(before.D && { D: before.D }) });
			list(before);
			plug({ C: "video3", [camera]: number });

			if (listed === "before the press") list();
			if (listed === "before the answer") beforeAnswer = () => list();
			expect((await press(camera)).success).toBe(true);
			beforeAnswer = () => undefined;
			const engine = layout;
			await expectSound(camera);
			if (pressAgain) await press(camera);
			await expectSound(camera);
			if (isDropped) await restart();
			if (listed === "later") list();
			await expectSound(camera);
			if (pressAgain && !isDropped) await press(camera);
			if (!isDropped) expect(layout).toBe(engine);

			// The list that never missed B is right about it all the time.
			const isKnown = listed !== "never" || before[camera] === number;
			const expected = isKnown && !isDropped ? AFTER[camera] : "A/B";
			expect(await records()).toEqual([expected, expected, expected]);
			expect(nextStart(camera === "D" ? { D: "video5" } : {})).toBe(expected);
		});
});

describe("the camera on air", () => {
	const offer = () => getLayoutSwapInput();

	test.each([
		["its old number", "video2"],
		["a new number", "video4"],
		["A's old number", "video1"],
	])("swaps when B covers under %s and is listed", async (_, number) => {
		plug({ C: "video3", B: number });
		onAir = "B";
		list({ C: "video3" });
		expect(offer()).toBeNull();
		expect((await press("B")).success).toBe(false);
		expect(layout).toBe("A/B");
		expect(await records()).toEqual(["A/B", "A/B", "A/B"]);

		list();
		expect(offer()).toBe(number);
		expect((await press("B")).success).toBe(true);
		expect((await press("B")).success).toBe(true);
		expect(layout).toBe("B/A");
		expect(await records()).toEqual(["B/A", "B/A", "B/A"]);
		expect(nextStart()).toBe("B/A");
	});

	test("does not swap when the list still has B on the number of another one", () => {
		plug({ C: "video2" });
		list(HOME);
		expect(offer()).toBeNull();
	});
});

describe("a camera that no list has named yet", () => {
	const pressUnlisted = async () => {
		plug({ C: "video3" });
		list();
		plug({ C: "video3", B: "video4" });
		await press("B");
	};

	test("is followed by another switch, and both are saved in their order", async () => {
		await pressUnlisted();
		await press("C");
		await expectSound("B");
		list();
		expect(await records()).toEqual(["C/A", "C/A", "C/A"]);
	});

	test("goes, and the next one on its number does not take its place", async () => {
		await pressUnlisted();
		plug({ C: "video3", D: "video4" });
		list();
		expect(await records()).toEqual(["A/B", "A/B", "A/B"]);
	});

	test("goes before the engine answers, and the next one on its number does not take its place", async () => {
		beforeAnswer = () => plug({ C: "video3", D: "video4" });
		await pressUnlisted();
		list();
		expect(await records()).toEqual(["A/B", "A/B", "A/B"]);
	});

	test("has another number when the list names it", async () => {
		await pressUnlisted();
		plug({ C: "video3", B: "video5" });
		list();
		expect(await records()).toEqual(["B/A", "B/A", "B/A"]);
		expect(getConfig().source).toBe("video5");
	});

	test("does not replace a main camera that was chosen since", async () => {
		await pressUnlisted();
		getConfig().source = "video3";
		noteSourceSelectionWrite("video3");
		list();
		expect((await records())[0]).toBe("C/B");
	});

	test("keeps the saved pair when it is the main one of it", async () => {
		delete getConfig().source_stable_id;
		plug({ C: "video3" });
		list();
		plug({ C: "video3", B: "video2" });
		list();
		await press("B");
		expect(getConfig()).toMatchObject({
			source: "video1",
			composition: { secondary_stable_id: "usb:B" },
		});
	});
});
