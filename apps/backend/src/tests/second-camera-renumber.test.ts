/**
 * The second camera of a layout stays the same physical camera when it comes
 * back under another `/dev/video` number.
 *
 * Real saves, Starts, live edits, hotplug refreshes and a restoration, against
 * an engine on a real socket that knows only the cameras plugged in now: it
 * opens the camera behind the number it is sent and refuses a number nobody has.
 * Where CeraUI cannot tell that a camera is the saved one, it sends none in its
 * place.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { GetCapabilitiesResult } from "@ceraui/cerastream";
import type {
	CompositionConfig,
	StreamingSetConfigInput,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import { runtimeConfigSchema } from "../helpers/config-schemas.ts";
import { getConfig, getConfigFilePath, saveConfig } from "../modules/config.ts";
import {
	handleSetProfile,
	resetSetProfile,
} from "../modules/remote-control/set-profile.ts";
import { wireSetProfile } from "../modules/remote-control/set-profile-wiring.ts";
import { compositionRevision } from "../modules/streaming/composition-revision.ts";
import { readInflightMarker } from "../modules/streaming/config-change-staging.ts";
import * as sources from "../modules/streaming/sources.ts";
import { runStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import { retireLostStreamSession } from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import {
	setConfigProcedure,
	streamingStartProcedure,
	streamingStopProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import {
	releasedEnd,
	STREAM_Y,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import { engineDevice, OSMO_MODES } from "./helpers/dual-mode-camera.ts";
import { productionStream } from "./helpers/production-stream.ts";

const FEATURES = ["composition", "composition-geometry"];
const CAPS: GetCapabilitiesResult = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "3840x2160",
	},
	encoder: {
		codecs: ["h264"],
		bitrate_range: { min: 500, max: 8000, unit: "kbps" },
	},
	sources: ["hdmi", "libuvch264", "usb_mjpeg"].map((id) => ({
		id,
		supports_audio: true,
		supports_resolution_override: true,
		supports_framerate_override: true,
		default_resolution: "1920x1080",
		default_framerate: 30,
	})),
	features: FEATURES,
};

const camera =
	(name: string, serial = name) =>
	(number: number) =>
		engineDevice(
			`video${number}`,
			"uvc_h264",
			OSMO_MODES,
			name,
			`usb:2ca3:0023:${serial}`,
		);
const main = camera("MAIN");
const inset = camera("INSET");
const other = camera("OTHER");

const commitStream = streamSessionProductionDeps.onStreamCommitted;

const LAYOUT: CompositionConfig = {
	secondary_input_id: "video2",
	layout: "pip-top-right",
	alpha: 1,
};

let plugged: ReturnType<typeof main>[];
let stream: Awaited<ReturnType<typeof productionStream>>;
/** The name of the second camera each accepted Start or live edit put on air. */
let onAir: (string | undefined)[];
let sent: { secondary_input_id: string }[];

const second = (params: Record<string, unknown> | undefined) =>
	params?.composition as { secondary_input_id: string } | undefined;
const open = (params: Record<string, unknown> | undefined) => {
	const layout = second(params);
	if (layout === undefined) return true;
	sent.push(layout);
	return plugged.some((row) => row.input_id === layout.secondary_input_id);
};
const record = (params: Record<string, unknown> | undefined) =>
	onAir.push(
		plugged.find((row) => row.input_id === second(params)?.secondary_input_id)
			?.display_name,
	);

/** The cameras plugged in from now on, as a hotplug reports them. */
async function plug(...cameras: typeof plugged): Promise<void> {
	plugged = cameras;
	await sources.refreshSourcesForHotplug(cameras, {
		fetchEngineDevices: async () => ({ devices: cameras }) as never,
	});
}

const context = () => ({ context: makeRpcContext() });
const save = (input: StreamingSetConfigInput) =>
	call(setConfigProcedure, input, context());
const start = () => call(streamingStartProcedure, {}, context());
const stop = () => call(streamingStopProcedure, undefined, context());
const saved = async () =>
	(await Bun.file(getConfigFilePath()).json()).composition as
		| CompositionConfig
		| undefined;

beforeEach(async () => {
	onAir = [];
	sent = [];
	stream = await productionStream({
		name: "second-camera",
		caps: CAPS,
		peer: { receipts: true, features: FEATURES, devices: () => plugged },
	});
	stream.peer.handleStart((params, answer, refuse) => {
		if (!open(params)) return refuse("secondary-unavailable");
		record(params);
		answer();
	});
	stream.peer.handleChange((params, reply, _drop, refuse) => {
		if (!open(params)) return refuse("cerastream.params.invalid");
		record(params);
		reply("applied");
	});
	stream.peer.handleStop((params, reply) => {
		stream.peer.setFacts({
			...vacantFacts,
			last_end: releasedEnd(String(params?.attempt_id)),
		});
		stream.peer.useNextStream(STREAM_Y);
		reply("released");
	});
	sources.resetEngineDeviceCache();
	await plug(main(1), inset(2));
	expect(await save({ source: "video1" })).toMatchObject({ success: true });
	expect(await save({ composition: LAYOUT })).toMatchObject({ success: true });
});

afterEach(async () => {
	await stop();
	sources.resetEngineDeviceCache();
	await stream.close();
	// The identity is CeraUI's own: no request to the engine carries it.
	for (const layout of sent)
		expect(layout).not.toHaveProperty("secondary_stable_id");
});

const EDITS: Record<string, StreamingSetConfigInput> = {
	"a preset": { composition_patch: { layout: "pip-bottom-left" } },
	"a move and resize": {
		composition_rect: { x: 0.1, y: 0.1, width: 0.25, height: 0.25 },
	},
	"the opacity": { composition_patch: { alpha: 0.5 } },
};

// The number it had is free, or another camera has it by now.
const RETURNS = {
	"its number is free": () => [main(1), inset(5)],
	"another camera has its number": () => [main(1), other(2), inset(5)],
	"the main camera has its number": () => [main(2), inset(1)],
} as const;

for (const [where, cameras] of Object.entries(RETURNS)) {
	for (const [name, edit] of Object.entries(EDITS)) {
		test(`live, ${where}: ${name} reaches the camera that came back`, async () => {
			expect(await start()).toMatchObject({ success: true });
			await plug(...cameras());

			expect(await save({ ...edit, apply_now: true })).toMatchObject({
				success: true,
				configChange: { result: "applied" },
			});
			expect(onAir).toEqual(["INSET", "INSET"]);
		});
	}

	test(`${where}: the next Start opens the camera that came back`, async () => {
		await plug(...cameras());

		expect(await start()).toMatchObject({ success: true });
		expect(onAir).toEqual(["INSET"]);
	});
}

const UNAVAILABLE = {
	success: false,
	failure: {
		class: "capture_source_unavailable",
		captureCause: "secondary-unavailable",
	},
};
const MOVE: StreamingSetConfigInput = {
	composition_patch: { layout: "pip-bottom-left" },
	apply_now: true,
};

/** The engine dies under the running stream, and CeraUI brings the stream back. */
async function engineDies(): Promise<string> {
	stream.peer.restart(crypto.randomUUID());
	stream.peer.setFacts(vacantFacts, false);
	stream.peer.useNextStream(STREAM_Y);
	await retireLostStreamSession();
	return (await runStreamRestoration({ publish: () => {} })).result;
}

test("the saved layout names the new number, and an edit made before it is not refused as stale", async () => {
	const before = compositionRevision(getConfig());
	await plug(main(1), other(2), inset(5));

	expect(await saved()).toMatchObject({
		...LAYOUT,
		secondary_input_id: "video5",
	});
	expect(compositionRevision(getConfig())).toBe(before);
});

test("what CeraUI reads back after a restart still names the camera, also in the middle of a live edit", async () => {
	const camera = { secondary_stable_id: inset(2).stable_id };
	const file = await Bun.file(getConfigFilePath()).json();
	expect(runtimeConfigSchema.parse(file).composition).toMatchObject(camera);

	expect(await start()).toMatchObject({ success: true });
	const reached = Promise.withResolvers<() => void>();
	stream.peer.handleChange((_params, reply) =>
		reached.resolve(() => reply("applied")),
	);
	const editing = save(MOVE);
	const answer = await reached.promise;
	expect(readInflightMarker()?.candidate).toMatchObject({
		composition: camera,
		saved_composition: camera,
	});
	answer();
	expect(await editing).toMatchObject({ success: true });
});

test("away, with its number taken by another camera: Start is refused, nothing is sent and the choice stays", async () => {
	await plug(main(1), other(2));

	expect(await start()).toMatchObject(UNAVAILABLE);
	expect(sent).toEqual([]);
	expect(await saved()).toMatchObject(LAYOUT);

	await plug(main(1), other(2), inset(5));
	expect(await start()).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET"]);
});

test("away live, with its number taken by another camera: an edit is refused, nothing is sent, and it works once the camera is back", async () => {
	expect(await start()).toMatchObject({ success: true });
	await plug(main(1), other(2));

	expect(await save(MOVE)).toMatchObject({
		success: false,
		error: "source_taken_over",
	});
	expect(sent).toHaveLength(1);
	expect(await saved()).toMatchObject(LAYOUT);

	await plug(main(1), other(2), inset(5));
	expect(await save(MOVE)).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET", "INSET"]);
});

test("the operator can choose the camera that has its number now, live and for the next Start", async () => {
	expect(await start()).toMatchObject({ success: true });
	await plug(main(1), other(2));

	const choice = { composition_patch: { secondary_input_id: "video2" } };
	expect(await save({ ...choice, apply_now: true })).toMatchObject({
		success: true,
	});
	await plug(main(1), inset(2), other(6));
	expect(await save(MOVE)).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET", "OTHER", "OTHER"]);
	expect((await saved())?.secondary_input_id).toBe("video6");
});

test("cameras that swap numbers between the press and the launch keep their places", async () => {
	const prepared = await preparation.prepareSrtlaIpAddresses("");
	spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementationOnce(
		async () => {
			await plug(main(1), other(2), inset(5));
			return prepared;
		},
	);
	expect(await start()).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET"]);
});

/** A receive profile pushed from the platform restarts the running stream. */
async function switchProfile(): Promise<string> {
	wireSetProfile();
	try {
		const { status } = await handleSetProfile({
			commandId: crypto.randomUUID(),
			config: {
				presetId: "balanced",
				latencyMs: 2500,
				fecEnabled: false,
				recoveryMode: "standard",
			},
		});
		return status;
	} finally {
		resetSetProfile();
	}
}

// CeraUI launches these by itself, so they keep the main camera on air.
describe.each([
	["restored after an engine failure", engineDies, "recovered"],
	["restarted for a new profile", switchProfile, "applied"],
] as const)("a stream %s", (_why, relaunch, done) => {
	test("has the camera that came back", async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1), other(2), inset(5));

		expect(await relaunch()).toBe(done);
		expect(onAir).toEqual(["INSET", "INSET"]);
	});

	test("runs the main camera alone while the second one is away and another has its number", async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1), other(2));

		expect(await relaunch()).toBe(done);
		expect(onAir).toEqual(["INSET", undefined]);
		expect(await saved()).toMatchObject(LAYOUT);
	});
});

// Some models report one serial for every unit, so either can be the saved one.
const twin = camera("TWIN", "INSET");

test.each([
	["plugged in when it was chosen", [main(1), inset(2), twin(3)], [twin(3)]],
	["plugged in later", [main(1), inset(2)], [twin(3), inset(5)]],
] as const)(
	"a camera with the same serial, %s, is never sent in its place",
	async (_when, chosen, after) => {
		await plug(...chosen);
		expect(
			await save({ composition_patch: { secondary_input_id: "video2" } }),
		).toMatchObject({ success: true });
		await plug(main(1), ...after);

		expect(await start()).toMatchObject({ success: false });
		expect(onAir).toEqual([]);
		expect((await saved())?.secondary_input_id).toBe("video2");
	},
);

test("a layout saved by an older CeraUI follows its camera once a stream has shown it", async () => {
	delete getConfig().composition?.secondary_stable_id;
	saveConfig();
	const noted = Promise.withResolvers<void>();
	const note = sources.noteStreamedSecondCamera;
	spyOn(sources, "noteStreamedSecondCamera").mockImplementation((...args) => {
		note(...args);
		noted.resolve();
	});
	spyOn(streamSessionProductionDeps, "onStreamCommitted").mockImplementation(
		(...args) => commitStream?.(...args),
	);

	expect(await start()).toMatchObject({ success: true });
	await noted.promise;
	await plug(main(1), other(2), inset(5));
	expect(await save(MOVE)).toMatchObject({ success: true });
	await stop();
	expect(await start()).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET", "INSET", "INSET"]);
});
