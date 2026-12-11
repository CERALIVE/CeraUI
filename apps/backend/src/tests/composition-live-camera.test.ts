/**
 * A live layout edit keeps the camera the stream runs.
 *
 * Live with camera A in the inset, a save without `apply_now` may choose camera
 * B for the next start. A layout-only edit (a preset, the opacity, a placement:
 * no camera named) must then move the inset the engine runs, still A, and the
 * same geometry must land on the saved B: neither camera changes, whether B is
 * plugged in or not. Naming a camera still replaces the running one, and
 * turning composition off still takes the inset off. Each case reads back what
 * reached the engine, what is saved (memory and `config.json`) and the launch
 * record a restoration would bring back.
 */
import {
	afterEach,
	beforeEach,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ChangeConfigParams,
	type GetCapabilitiesResult,
	SCHEMA_VERSION,
} from "@ceralive/cerastream";
import type {
	CompositionConfig,
	StreamingSetConfigInput,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../modules/config.ts";
import {
	pinLaunchedAudio,
	pinnedLaunchedAudio,
} from "../modules/streaming/armed-stream-marker.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import { cerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	changeEngineRuntimeConfig,
	setApplyNowGateForTest,
} from "../modules/streaming/config-change-bridge.ts";
import {
	clearStagedConfigChange,
	defaultStagingDeps,
} from "../modules/streaming/config-change-staging.ts";
import { initPipelines } from "../modules/streaming/pipelines.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import { setConfigProcedure } from "../rpc/procedures/streaming.procedure.ts";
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
};

const RUNNING: CompositionConfig = {
	secondary_input_id: "camera-a",
	layout: "pip-top-right",
	alpha: 1,
};
const NEXT: CompositionConfig = {
	secondary_input_id: "camera-b",
	layout: "pip-bottom-left",
	alpha: 0.4,
};
const PLACED = { x: 0.05, y: 0.45, width: 0.5, height: 0.5 };

const EDITS: readonly {
	readonly name: string;
	readonly input: StreamingSetConfigInput;
	readonly onto: (composition: CompositionConfig) => CompositionConfig;
}[] = [
	{
		name: "an opacity change",
		input: { composition_patch: { alpha: 0.6 } },
		onto: (composition) => ({ ...composition, alpha: 0.6 }),
	},
	{
		name: "a preset",
		input: { composition_patch: { layout: "pip-top-left" } },
		onto: (composition) => ({ ...composition, layout: "pip-top-left" }),
	},
	{
		name: "a placement",
		input: { composition_rect: PLACED },
		onto: (composition) => ({ ...composition, layout: "custom", rect: PLACED }),
	},
];

type Engine = {
	running: CompositionConfig | undefined;
	readonly sent: { params: ChangeConfigParams; clear: boolean }[];
};

let directory: string;
let previousPath: string;
let previousConfig: ReturnType<typeof getConfig>;
let changeConfig: Mock<typeof cerastreamBackend.changeConfig> | undefined;

function engineWith(cameras: readonly string[]): Engine {
	const engine: Engine = { running: RUNNING, sent: [] };
	changeConfig = spyOn(cerastreamBackend, "changeConfig").mockImplementation(
		async (params, clear = false) => {
			engine.sent.push({ params, clear });
			const next = clear ? undefined : (params.composition ?? engine.running);
			if (next !== undefined && !cameras.includes(next.secondary_input_id))
				return {
					attempt_id: "engine-live",
					phase: "reverted",
					state: "streaming",
				};
			engine.running = next;
			return {
				attempt_id: "engine-live",
				phase: "applied",
				state: "streaming",
			};
		},
	);
	return engine;
}

const save = (input: StreamingSetConfigInput) =>
	call(setConfigProcedure, input, { context: makeRpcContext() });
const disk = async () =>
	(await Bun.file(getConfigFilePath()).json()) as Record<string, unknown>;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "composition-live-camera-"));
	previousPath = getConfigFilePath();
	previousConfig = structuredClone(getConfig());
	setConfigFilePath(join(directory, "config.json"));
	getConfig().composition = { ...RUNNING };
	pinLaunchedAudio({ ...acceptStartAudio().config, composition: RUNNING });
	spyOn(defaultStagingDeps, "writeMarker").mockImplementation(() => {});
	spyOn(defaultStagingDeps, "removeMarker").mockImplementation(() => {});
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: CAPS,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	setApplyNowGateForTest({
		isStreamLive: () => true,
		dispatch: async (delta) => {
			const outcome = await changeEngineRuntimeConfig(delta, "live-edit");
			return {
				result: outcome.phase === "applied" ? "applied" : "reverted",
				attemptId: "live-edit",
			};
		},
	});
	expect(await save({ composition: NEXT })).toMatchObject({ success: true });
});

afterEach(async () => {
	changeConfig?.mockRestore();
	changeConfig = undefined;
	pinLaunchedAudio(undefined);
	setApplyNowGateForTest(null);
	clearStagedConfigChange();
	spyOn(defaultStagingDeps, "writeMarker").mockRestore();
	spyOn(defaultStagingDeps, "removeMarker").mockRestore();
	clearCapabilitiesCache();
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), previousConfig);
	setConfigFilePath(previousPath);
	await rm(directory, { recursive: true, force: true });
});

for (const cameras of [["camera-a", "camera-b"], ["camera-a"]]) {
	const b = cameras.includes("camera-b") ? "present" : "unplugged";
	for (const edit of EDITS) {
		test(`camera B ${b}: ${edit.name} moves the running inset on A and the saved one on B`, async () => {
			const engine = engineWith(cameras);
			const result = await save({ ...edit.input, apply_now: true });

			expect(engine.sent).toEqual([
				{ params: { composition: edit.onto(RUNNING) }, clear: false },
			]);
			expect(engine.running).toEqual(edit.onto(RUNNING));
			expect(result).toMatchObject({
				success: true,
				applied: { composition: edit.onto(NEXT) },
				configChange: { result: "applied" },
			});
			expect(getConfig().composition).toEqual(edit.onto(NEXT));
			expect((await disk()).composition).toEqual(edit.onto(NEXT));
			expect(pinnedLaunchedAudio()?.composition).toEqual(edit.onto(RUNNING));
		});
	}
}

test("a layout edit while the running stream has no inset is refused and sends nothing", async () => {
	pinLaunchedAudio(acceptStartAudio().config);
	const engine = engineWith(["camera-a", "camera-b"]);
	expect(
		await save({ composition_patch: { alpha: 0.6 }, apply_now: true }),
	).toMatchObject({ success: false, error: "composition_off" });
	expect(engine.sent).toEqual([]);
	expect(getConfig().composition).toEqual(NEXT);
	expect((await disk()).composition).toEqual(NEXT);
});

test("naming a camera still replaces the one the stream runs", async () => {
	const engine = engineWith(["camera-a", "camera-b", "camera-c"]);
	const result = await save({
		composition_patch: { secondary_input_id: "camera-c" },
		apply_now: true,
	});
	expect(result).toMatchObject({
		success: true,
		configChange: { result: "applied" },
	});
	expect(engine.running?.secondary_input_id).toBe("camera-c");
	expect(getConfig().composition?.secondary_input_id).toBe("camera-c");
	expect(pinnedLaunchedAudio()?.composition?.secondary_input_id).toBe(
		"camera-c",
	);
});

test("turning composition off still takes the inset off the running stream", async () => {
	const engine = engineWith(["camera-a", "camera-b"]);
	const result = await save({ composition: null, apply_now: true });
	expect(result).toMatchObject({
		success: true,
		configChange: { result: "applied" },
	});
	expect(engine.sent).toEqual([{ params: {}, clear: true }]);
	expect(engine.running).toBeUndefined();
	expect(getConfig().composition).toBeUndefined();
	expect((await disk()).composition).toBeUndefined();
	expect(pinnedLaunchedAudio()?.composition).toBeUndefined();
});
