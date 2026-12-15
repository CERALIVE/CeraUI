/**
 * Every composition write from two clients with stale views composes.
 *
 * Two simulated clients each hold their own (often stale) copy of the device's
 * composition and send exactly what the card and the designer send from such a
 * view: enable and disable as whole compositions, every other control as a
 * delta (`composition_patch`, `composition_rect`). Steps interleave
 * deterministically (a seeded generator, no timers), idle and live, with live
 * changes sometimes refused by the engine. Starts and Stops come between the
 * writes, and each write asks to change the running stream exactly when the
 * session is live as it is sent, as the browser's lane decides. After every step
 * the device's saved composition equals a plain reference model that applies
 * each control's intent to the device's own state, and while live the engine
 * runs exactly what is saved: a Start runs the saved composition, and every
 * applied change is what was saved. The saved composition is also read back
 * from `config.json` after every step, and every step that changes it flushes
 * the file. The flush itself is stubbed: the atomic-write tests own durability,
 * and a real fsync per save made this file slow enough to time out under
 * parallel test runs.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs, { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type GetCapabilitiesResult,
	SCHEMA_VERSION,
} from "@ceralive/cerastream";
import {
	COMPOSITION_LAYOUT_DEFAULT,
	COMPOSITION_LAYOUTS,
	type CompositionConfig,
	type CompositionRect,
	presetRect,
	type StreamingSetConfigInput,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../modules/config.ts";
import { pinLaunchedAudio } from "../modules/streaming/armed-stream-marker.ts";
import * as audio from "../modules/streaming/audio.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import { setApplyNowGateForTest } from "../modules/streaming/config-change-bridge.ts";
import {
	clearStagedConfigChange,
	defaultStagingDeps,
} from "../modules/streaming/config-change-staging.ts";
import { initPipelines } from "../modules/streaming/pipelines.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import {
	getConfigProcedure,
	setConfigProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";

const CAPS: GetCapabilitiesResult = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "2160p",
	},
	encoder: {
		codecs: ["h264", "h265"],
		bitrate_range: { min: 500, max: 50000, unit: "kbps" },
	},
	sources: [],
	features: ["composition", "composition-geometry"],
	audio_backends: { supported: ["alsa", "pipewire"], active: "alsa" },
};
const FIRST_CANDIDATE = "camera-b";
const SECOND_INPUTS = ["camera-b", "camera-c", "camera-d"];

type Composition = CompositionConfig | undefined;
type Op =
	| { kind: "enable" }
	| { kind: "disable" }
	| { kind: "preset"; layout: (typeof COMPOSITION_LAYOUTS)[number] }
	| { kind: "custom" }
	| { kind: "second"; id: string }
	| { kind: "alpha"; value: number }
	| { kind: "place"; rect: CompositionRect };

/** What the card and the designer send for each control. */
function wireInput(op: Op, live: boolean): StreamingSetConfigInput {
	const now = live ? { apply_now: true } : {};
	switch (op.kind) {
		case "enable":
			return {
				composition: {
					secondary_input_id: FIRST_CANDIDATE,
					layout: COMPOSITION_LAYOUT_DEFAULT,
					alpha: 1,
				},
			};
		case "disable":
			return { composition: null };
		case "preset":
			return { composition_patch: { layout: op.layout }, ...now };
		case "custom":
			return { composition_patch: { layout: "custom" }, ...now };
		case "second":
			return { composition_patch: { secondary_input_id: op.id }, ...now };
		case "alpha":
			return { composition_patch: { alpha: op.value }, ...now };
		case "place":
			return { composition_rect: op.rect, ...now };
	}
}

/** The reference model: each control's intent applied to the device's own state. */
function model(device: Composition, op: Op): Composition {
	if (op.kind === "enable")
		return {
			secondary_input_id: FIRST_CANDIDATE,
			layout: COMPOSITION_LAYOUT_DEFAULT,
			alpha: 1,
		};
	if (op.kind === "disable" || device === undefined) return undefined;
	const { rect: _rect, ...withoutRect } = device;
	switch (op.kind) {
		case "preset":
			return { ...withoutRect, layout: op.layout };
		case "custom":
			return {
				...device,
				layout: "custom",
				rect:
					device.layout === "custom" ? device.rect : presetRect(device.layout),
			};
		case "second":
			return { ...device, secondary_input_id: op.id };
		case "alpha":
			return { ...device, alpha: op.value };
		case "place":
			return { ...device, layout: "custom", rect: op.rect };
	}
}

function generator(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A control the client's own view offers, as the card and the designer render it. */
function pickOp(
	view: Composition,
	live: boolean,
	next: () => number,
): Op | undefined {
	const pick = <T>(items: readonly T[]): T =>
		items[Math.floor(next() * items.length)] as T;
	if (view === undefined) return live ? undefined : { kind: "enable" };
	const kinds = ["preset", "second", "alpha", "place", "place"];
	if (view.layout !== "custom") kinds.push("custom");
	if (!live) kinds.push("disable");
	switch (pick(kinds)) {
		case "disable":
			return { kind: "disable" };
		case "preset":
			return { kind: "preset", layout: pick(COMPOSITION_LAYOUTS) };
		case "custom":
			return { kind: "custom" };
		case "second":
			return { kind: "second", id: pick(SECOND_INPUTS) };
		case "alpha":
			return { kind: "alpha", value: Math.round(next() * 20) / 20 };
		default: {
			const width = 1250 + Math.floor(next() * 8751);
			const height = 1250 + Math.floor(next() * 8751);
			return {
				kind: "place",
				rect: {
					x: Math.floor(next() * (10_001 - width)) / 10_000,
					y: Math.floor(next() * (10_001 - height)) / 10_000,
					width: width / 10_000,
					height: height / 10_000,
				},
			};
		}
	}
}

let directory: string;
let previousPath: string;
let previousConfig: ReturnType<typeof getConfig>;
let flushes = 0;

/** The composition `config.json` holds now, as a reboot would load it. */
function savedOnDisk(): Composition {
	const file = getConfigFilePath();
	if (!existsSync(file)) return undefined;
	return JSON.parse(readFileSync(file, "utf8")).composition;
}

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "composition-interleaving-"));
	previousPath = getConfigFilePath();
	previousConfig = structuredClone(getConfig());
	setConfigFilePath(join(directory, "config.json"));
	getConfig().composition = undefined;
	spyOn(defaultStagingDeps, "writeMarker").mockImplementation(() => {});
	spyOn(defaultStagingDeps, "removeMarker").mockImplementation(() => {});
	flushes = 0;
	spyOn(fs, "fsyncSync").mockImplementation(() => {
		flushes += 1;
	});
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: CAPS,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
});

afterEach(async () => {
	pinLaunchedAudio(undefined);
	setApplyNowGateForTest(null);
	clearStagedConfigChange();
	spyOn(defaultStagingDeps, "writeMarker").mockRestore();
	spyOn(defaultStagingDeps, "removeMarker").mockRestore();
	spyOn(fs, "fsyncSync").mockRestore();
	clearCapabilitiesCache();
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), previousConfig);
	setConfigFilePath(previousPath);
	await rm(directory, { recursive: true, force: true });
});

test.each([
	{ newer: true, firstApplies: true },
	{ newer: false, firstApplies: true },
	{ newer: false, firstApplies: false },
])(
	"one late save protects another tab's newer layout ($newer); earlier Apply committed ($firstApplies)",
	async ({ newer, firstApplies }) => {
		const tab1 = { context: makeRpcContext() };
		const tab2 = { context: makeRpcContext() };
		const initial = model(undefined, { kind: "enable" });
		await call(setConfigProcedure, { composition: initial }, tab1);
		// The live stream these writes edit was launched with that composition.
		pinLaunchedAudio({ ...acceptStartAudio().config, composition: initial });
		const readRevision = async () =>
			(await call(getConfigProcedure, undefined, tab1)).composition_revision;
		const expected = (await readRevision()) ?? "missing";
		const firstRect = { x: 0.1, y: 0.1, width: 0.4, height: 0.4 };
		const queuedRect = { ...firstRect, x: 0.2 };
		const entered = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		let engineWrites = 0;
		let live = true;
		setApplyNowGateForTest({
			isStreamLive: () => live,
			dispatch: async () => {
				engineWrites += 1;
				entered.resolve();
				await answer.promise;
				return firstApplies
					? { result: "applied", attemptId: "first" }
					: { result: "rejected", reason: "change_config_unsupported" };
			},
		});
		const first = {
			composition_rect: firstRect,
			apply_now: true,
			composition_write: { expected, next: "tab-1-first" },
		};
		const applying = call(setConfigProcedure, first, tab1);
		await entered.promise;
		answer.resolve();
		await applying; // The device finishes A, but tab 1 has yet to receive its reply.
		live = false;
		if (newer) {
			const competing = {
				composition_patch: { layout: "pip-bottom-left" },
				composition_write: {
					expected: (await readRevision()) ?? "missing",
					next: "tab-2",
				},
			} as const;
			expect((await call(setConfigProcedure, competing, tab2)).success).toBe(
				true,
			);
		}
		const queued = {
			composition_rect: queuedRect,
			composition_write: {
				expected,
				after: "tab-1-first",
				next: "tab-1-queued",
			},
		};
		const result = await call(setConfigProcedure, queued, tab1);
		expect(savedOnDisk()).toEqual(
			model(
				initial,
				newer
					? { kind: "preset", layout: "pip-bottom-left" }
					: { kind: "place", rect: queuedRect },
			),
		);
		expect(getConfig().composition).toEqual(savedOnDisk());
		expect(engineWrites).toBe(1);
		if (newer) {
			expect(result.success).toBe(false);
			expect(result.error).toBe("composition_stale");
			expect(result.applied?.composition).toBeUndefined();
		} else expect(result.success).toBe(true);
	},
);

test("an unversioned Apply waiting for audio refresh cannot overwrite a newer camera save", async () => {
	const tab1 = { context: makeRpcContext() };
	const tab2 = { context: makeRpcContext() };
	const initial = model(undefined, { kind: "enable" });
	await call(setConfigProcedure, { composition: initial }, tab1);
	// The live stream the Apply edits was launched with that composition.
	pinLaunchedAudio({ ...acceptStartAudio().config, composition: initial });
	const refreshing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const refresh = spyOn(
		audio,
		"refreshBluetoothAudioDevices",
	).mockImplementation(async () => {
		refreshing.resolve();
		await release.promise;
	});
	let dispatched = 0;
	setApplyNowGateForTest({
		isStreamLive: () => true,
		dispatch: async () => {
			dispatched += 1;
			return { result: "applied", attemptId: "layout" };
		},
	});
	const applying = call(
		setConfigProcedure,
		{
			composition_patch: { layout: "pip-bottom-left" },
			audio_backend: "pipewire",
			apply_now: true,
		},
		tab1,
	);
	try {
		await refreshing.promise;
		const pick = await call(
			setConfigProcedure,
			{
				composition_patch: { secondary_input_id: "camera-c" },
			},
			tab2,
		);
		expect(pick.success).toBe(true);
	} finally {
		release.resolve();
		refresh.mockRestore();
	}
	const result = await applying;
	expect(savedOnDisk()).toEqual(
		model(initial, { kind: "second", id: "camera-c" }),
	);
	expect(getConfig().composition).toEqual(savedOnDisk());
	expect(dispatched).toBe(0);
	expect(result.success).toBe(false);
	expect(result.error).toBe("composition_stale");
});

test("a stale placement preserves another tab's opacity without blocking the placement", async () => {
	const tab1 = { context: makeRpcContext() };
	const tab2 = { context: makeRpcContext() };
	const initial = model(undefined, { kind: "enable" });
	await call(setConfigProcedure, { composition: initial }, tab1);
	const snapshot = await call(getConfigProcedure, undefined, tab1);
	const opacity = await call(
		setConfigProcedure,
		{ composition_patch: { alpha: 0 } },
		tab2,
	);
	expect(opacity.success).toBe(true);
	const rect = { x: 0.1, y: 0.1, width: 0.4, height: 0.4 };
	const late = {
		composition_rect: rect,
		composition_write: {
			expected: snapshot.composition_revision ?? "missing",
			next: "placement",
		},
	};
	expect((await call(setConfigProcedure, late, tab1)).success).toBe(true);
	expect(savedOnDisk()).toEqual(
		model(model(initial, { kind: "alpha", value: 0 }), { kind: "place", rect }),
	);
});

const SUCCESSORS = {
	alpha: { kind: "alpha", value: 0.8 },
	second: { kind: "second", id: "camera-c" },
	disable: { kind: "disable" },
} as const satisfies Record<string, Op>;

test.each([
	{ live: false, competitor: true, successor: "alpha" },
	{ live: false, competitor: true, successor: "second" },
	{ live: false, competitor: true, successor: "disable" },
	{ live: true, competitor: true, successor: "alpha" },
	{ live: false, competitor: false, successor: "alpha" },
	{ live: true, competitor: false, successor: "alpha" },
] as const)(
	"a placement saved onto another tab's newer opacity cannot vouch for tab 1's queued $successor edit (another tab saved: $competitor, live: $live)",
	async ({ live, competitor, successor }) => {
		const tab1 = { context: makeRpcContext() };
		const tab2 = { context: makeRpcContext() };
		const initial = model(undefined, { kind: "enable" });
		await call(setConfigProcedure, { composition: initial }, tab1);
		// A live stream was launched with that composition.
		if (live)
			pinLaunchedAudio({ ...acceptStartAudio().config, composition: initial });
		const readRevision = async () =>
			(await call(getConfigProcedure, undefined, tab1)).composition_revision ??
			"missing";
		// Tab 1 drags and then edits before either reaches the device.
		const expected = await readRevision();
		let streaming = live;
		let engineWrites = 0;
		setApplyNowGateForTest({
			isStreamLive: () => streaming,
			dispatch: async () => {
				engineWrites += 1;
				return { result: "applied", attemptId: "step" };
			},
		});
		const hidden = { kind: "alpha", value: 0 } as const;
		if (competitor) {
			const saved = await call(
				setConfigProcedure,
				{
					...wireInput(hidden, live),
					composition_write: { expected: await readRevision(), next: "tab-2" },
				},
				tab2,
			);
			expect(saved.success).toBe(true);
		}
		const place = {
			kind: "place",
			rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 },
		} as const;
		const placed = await call(
			setConfigProcedure,
			{
				...wireInput(place, live),
				composition_write: { expected, next: "tab-1-drag" },
			},
			tab1,
		);
		expect(placed.success).toBe(true);
		streaming = false; // Stop went first; the queued edit is only saved.
		const op = SUCCESSORS[successor];
		const queued = await call(
			setConfigProcedure,
			{
				...wireInput(op, false),
				composition_write: {
					expected,
					after: "tab-1-drag",
					next: "tab-1-queued",
				},
			},
			tab1,
		);
		const placedOnto = model(
			competitor ? model(initial, hidden) : initial,
			place,
		);
		expect(savedOnDisk()).toEqual(
			competitor ? placedOnto : model(placedOnto, op),
		);
		expect(getConfig().composition).toEqual(savedOnDisk());
		expect(engineWrites).toBe(live ? (competitor ? 2 : 1) : 0);
		if (competitor) {
			expect(queued.success).toBe(false);
			expect(queued.error).toBe("composition_stale");
			expect(queued.applied?.composition).toBeUndefined();
		} else expect(queued.success).toBe(true);
	},
);

test("one tab's own placements and opacity edits, all sent before any reply, all save", async () => {
	const tab1 = { context: makeRpcContext() };
	const initial = model(undefined, { kind: "enable" });
	await call(setConfigProcedure, { composition: initial }, tab1);
	const expected =
		(await call(getConfigProcedure, undefined, tab1)).composition_revision ??
		"missing";
	const chain: readonly [Op, string | undefined, string][] = [
		[
			{ kind: "place", rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 } },
			undefined,
			"drag",
		],
		[{ kind: "alpha", value: 0.5 }, "drag", "opacity"],
		[
			{ kind: "place", rect: { x: 0.5, y: 0.5, width: 0.3, height: 0.3 } },
			"opacity",
			"second-drag",
		],
		[{ kind: "alpha", value: 0.25 }, "second-drag", "second-opacity"],
	];
	let device: Composition = initial;
	for (const [op, after, next] of chain) {
		const result = await call(
			setConfigProcedure,
			{
				...wireInput(op, false),
				composition_write: { expected, ...(after ? { after } : {}), next },
			},
			tab1,
		);
		expect(result.success, next).toBe(true);
		device = model(device, op);
		expect(savedOnDisk(), next).toEqual(device);
	}
});

for (const seed of [7, 1337, 20261115]) {
	test(`seed ${seed}: two clients with stale views, idle and live, always match the reference model`, async () => {
		const next = generator(seed);
		const views: [Composition, Composition] = [undefined, undefined];
		let device: Composition;
		let live = false;
		const engine: { refuses: boolean; saw: Composition | null } = {
			refuses: false,
			saw: null,
		};
		setApplyNowGateForTest({
			isStreamLive: () => live,
			dispatch: async (delta) => {
				engine.saw = delta.composition ?? undefined;
				return engine.refuses
					? { result: "reverted", attemptId: "step", reason: "change_rejected" }
					: { result: "applied", attemptId: "step" };
			},
		});
		let running: Composition;
		let steps = 0;
		while (steps < 160) {
			if (next() < 0.1) {
				live = !live;
				running = live ? getConfig().composition : undefined;
				// A Start records the launch it ran; a Stop clears the record.
				pinLaunchedAudio(
					live
						? { ...acceptStartAudio().config, composition: running }
						: undefined,
				);
			}
			const client = next() < 0.5 ? 0 : 1;
			const op = pickOp(views[client], live, next);
			if (op === undefined) continue;
			engine.refuses = live && next() < 0.2;
			engine.saw = null;
			steps += 1;
			const flushesBefore = flushes;

			const result = await call(setConfigProcedure, wireInput(op, live), {
				context: makeRpcContext(),
			});
			const engineSaw = engine.saw as Composition | null;
			const refusedByEngine = live && engine.refuses && engineSaw !== null;
			const expected = refusedByEngine ? device : model(device, op);
			const step = { seed, steps, client, op, live, device, result };

			expect(getConfig().composition, JSON.stringify(step)).toEqual(expected);
			expect(savedOnDisk(), JSON.stringify(step)).toEqual(expected);
			if (!Bun.deepEquals(expected, device))
				expect(flushes, JSON.stringify(step)).toBeGreaterThan(flushesBefore);
			if (device === undefined && op.kind !== "enable" && op.kind !== "disable")
				expect(result, JSON.stringify(step)).toMatchObject({
					success: false,
					error: "composition_off",
				});
			if (engineSaw !== null)
				expect(engineSaw, JSON.stringify(step)).toEqual(model(device, op));
			if (engineSaw !== null && !refusedByEngine) running = engineSaw;
			if (live)
				expect(running, JSON.stringify({ ...step, running })).toEqual(
					getConfig().composition,
				);

			device = getConfig().composition;
			views[client] = device;
			if (next() < 0.4) views[client === 0 ? 1 : 0] = device;
		}
	});
}
