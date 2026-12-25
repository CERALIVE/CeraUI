/*
 * W4A4-F5 — a LIVE node path is not proof of the operator's device.
 *
 * Confirmed on hardware (192.168.78.131, 2026-07-31 19:55Z) with a DJI Osmo
 * Pocket 3 and a RØDE HDMI-to-USB-C enumerated simultaneously. The operator
 * selected the RØDE at `/dev/video3`; both cameras were then dropped and brought
 * back in the OPPOSITE order, so the RØDE took `/dev/video1,2` and the **Osmo
 * took over `/dev/video3`** — the exact node the saved config names.
 *
 * `config` was untouched (`source: "/dev/video3"`, `pipeline: "usb_mjpeg"`) while
 * `/dev/video3` was now a `libuvch264` device, and a preview on the operator's
 * own configured source delivered **45 frames / 1 472 962 bytes with zero errors
 * and zero typed transitions** — a healthy-looking preview of a camera they did
 * not choose.
 *
 * The identity layer was never at fault: `stable_id` survived on both devices and
 * `last_seen_devices` migrated both rows correctly. Only the SELECTION failed to
 * follow, because `resolveSourceIdentity` short-circuited on the node path being
 * live without ever asking WHICH device now holds it:
 *
 *   if (sources.some((s) => s.id === sourceId)) return sourceId;
 *
 * And it could not be recovered retroactively: after the fold `/dev/video3` had
 * three claimants in `last_seen_devices`, so `unambiguousStableId` correctly
 * REFUSED to guess (#263). The missing piece is an anchor written at SELECTION
 * time — `config.source_stable_id`.
 *
 * These tests drive the REAL `setConfig` procedure, the REAL routing seam, the
 * REAL reconciler and the REAL preview-frame resolver against that hardware
 * topology. The regression controls (a genuine same-identity renumber, an
 * anchorless legacy config, an anchored path still held by its own device) are
 * as load-bearing as the repro: the fix must not cost the migration behaviour
 * todos 12/13 exist to protect.
 */

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "@ceraui/cerastream";
import type {
	CaptureDevice,
	DeviceKind,
	NetworkIngest,
	StreamingSetConfigInput,
	StreamSource,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";

import type { LastSeenDevice } from "../helpers/config-schemas.ts";
import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../modules/config.ts";
import {
	clearCapabilitiesCache,
	getCapabilities,
} from "../modules/streaming/capabilities.ts";
import { duringInputSwitch } from "../modules/streaming/config-change-staging.ts";
import * as sourcesModule from "../modules/streaming/sources.ts";
import { resolvePreviewStartFrame } from "../modules/ui/preview-proxy.ts";
import {
	applySwitchInputFollow,
	setConfigProcedure,
	setStreamingProcedureDepsForTest,
} from "../rpc/procedures/streaming.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";
import { usbSockets } from "./helpers/usb-sockets.ts";

const realSources = { ...sourcesModule };

const NO_INGEST: NetworkIngest = { rtmp: null, srt: null };

// The board's own two cameras, with their real reported identities.
const RODE_NAME = "RØDE HDMI to USB-C: RØDE HDMI";
const RODE_STABLE = "usb:19f7:0080:RØDE_RØDE_HDMI_to_USB-C_OC0001967";
const OSMO_NAME = "DJIPocket3: OsmoPocket3";
const OSMO_STABLE = "usb:2ca3:0023:DJI_DJIPocket3_123456789ABCDEF";
const HDMI_NAME = "HDMI Input";
const HDMI_STABLE = "port:fdee0000.hdmirx-controller";

function capSource(id: string) {
	return {
		id,
		supports_audio: false,
		supports_resolution_override: true,
		supports_framerate_override: true,
		default_resolution: "1080p",
		default_framerate: 30,
	};
}

function goldenCapSources() {
	return ["hdmi", "usb_mjpeg", "v4l_mjpeg", "camlink", "libuvch264"].map(
		capSource,
	);
}

function captureDevice(
	input_id: string,
	kind: DeviceKind,
	overrides: Partial<CaptureDevice> = {},
): CaptureDevice {
	return {
		input_id,
		device_path: overrides.device_path ?? input_id,
		display_name: overrides.display_name ?? input_id,
		media_class: "video",
		kind,
		...(overrides.stable_id !== undefined
			? { stable_id: overrides.stable_id }
			: {}),
	};
}

function lastSeen(
	id: string,
	kind: DeviceKind,
	pipelineId: string,
	overrides: Partial<LastSeenDevice> = {},
): LastSeenDevice {
	return {
		id,
		displayName: overrides.displayName ?? id,
		kind,
		pipelineId,
		devicePath: overrides.devicePath ?? id,
		...(overrides.stableId !== undefined
			? { stableId: overrides.stableId }
			: {}),
		...(overrides.previousIds !== undefined
			? { previousIds: overrides.previousIds }
			: {}),
	};
}

function sourcesFrom(
	devices: readonly CaptureDevice[],
	lastStreamedSource: string,
	lastSeenDevices: readonly LastSeenDevice[],
): StreamSource[] {
	return realSources.buildSources({
		sources: goldenCapSources(),
		devices,
		networkIngest: NO_INGEST,
		lastStreamedSource,
		lastSeenDevices,
	});
}

function makeContext(): RPCContext {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	return {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
}

// ── Board topology, before and after the crossed renumber ───────────────────

/** PRE: the RØDE holds `/dev/video3`, the Osmo holds `/dev/video1`. */
function preDevices(): CaptureDevice[] {
	return [
		captureDevice("/dev/video3", "mjpeg", {
			display_name: RODE_NAME,
			stable_id: RODE_STABLE,
		}),
		captureDevice("/dev/video1", "uvc_h264", {
			display_name: OSMO_NAME,
			stable_id: OSMO_STABLE,
		}),
	];
}

/** POST: both came back in the opposite order — the Osmo now holds `/dev/video3`. */
function crossedDevices(): CaptureDevice[] {
	return [
		captureDevice("/dev/video1", "mjpeg", {
			display_name: RODE_NAME,
			stable_id: RODE_STABLE,
		}),
		captureDevice("/dev/video3", "uvc_h264", {
			display_name: OSMO_NAME,
			stable_id: OSMO_STABLE,
		}),
	];
}

/** POST, with the RØDE never coming back: only the Osmo holds `/dev/video3`. */
function osmoOnlyDevices(): CaptureDevice[] {
	return [
		captureDevice("/dev/video3", "uvc_h264", {
			display_name: OSMO_NAME,
			stable_id: OSMO_STABLE,
		}),
	];
}

/**
 * The board's OWN post-fold `last_seen_devices`, reproduced from the drill
 * transcript. Note `/dev/video3` has three claimants across these rows — which
 * is exactly why `unambiguousStableId` cannot recover the selection after the
 * fact, and why the anchor has to be written at selection time.
 */
function crossedSnapshots(): LastSeenDevice[] {
	return [
		lastSeen("/dev/video1", "mjpeg", "usb_mjpeg", {
			displayName: RODE_NAME,
			devicePath: "/dev/video1",
			stableId: RODE_STABLE,
			previousIds: ["/dev/video3", "/dev/video4"],
		}),
		lastSeen("/dev/video3", "uvc_h264", "libuvch264", {
			displayName: OSMO_NAME,
			devicePath: "/dev/video3",
			stableId: OSMO_STABLE,
			previousIds: ["/dev/video1", "/dev/video2"],
		}),
		lastSeen("/dev/video0", "hdmi", "hdmi", {
			displayName: HDMI_NAME,
			devicePath: "/dev/video0",
			stableId: HDMI_STABLE,
			previousIds: ["/dev/video3"],
		}),
	];
}

/** Seed the capability snapshot the REAL `getSourcesMessage()` folds against. */
async function seedCaps(features?: string[]): Promise<void> {
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: {
				platform: {
					supports_h265: true,
					hardware_accelerated: true,
					max_resolution: "3840x2160",
				},
				encoder: {
					codecs: ["h264"],
					bitrate_range: { min: 500, max: 20000, unit: "kbps" },
				},
				sources: goldenCapSources(),
				...(features !== undefined ? { features } : {}),
			},
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
}

function resetConfig(): void {
	const config = getConfig();
	config.source = undefined;
	config.source_stable_id = undefined;
	config.selected_video_input = undefined;
	config.last_seen_devices = [];
	realSources.resetEngineDeviceCache();
	clearCapabilitiesCache();
}

// ---------------------------------------------------------------------------
// The anchor is WRITTEN wherever the selection is persisted
// ---------------------------------------------------------------------------

describe("W4A4-F5 — the operator's selection carries an identity anchor", () => {
	const savedMockMode = process.env.MOCK_MODE;
	const savedNodeEnv = process.env.NODE_ENV;

	/** The list the procedure resolves against — swapped per test. */
	let procedureView: StreamSource[] = [];

	beforeAll(() => {
		delete process.env.MOCK_MODE;
		process.env.NODE_ENV = "test";
	});

	afterAll(() => {
		if (savedMockMode === undefined) delete process.env.MOCK_MODE;
		else process.env.MOCK_MODE = savedMockMode;
		if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = savedNodeEnv;
	});

	beforeEach(() => {
		resetConfig();
		setStreamingProcedureDepsForTest({
			getSourcesMessage: () => ({
				hardware: "rk3588",
				sources: procedureView,
			}),
			validatePersistedPipeline: () => ({ valid: true }),
		});
	});
	afterEach(() => {
		resetConfig();
		setStreamingProcedureDepsForTest(null);
	});

	test("setConfig persists the selected device's stable id beside its node path", async () => {
		procedureView = sourcesFrom(preDevices(), "/dev/video3", []);

		const saved = await call(
			setConfigProcedure,
			{ source: "/dev/video3" },
			{ context: makeContext() },
		);

		expect(saved.success).toBe(true);
		expect(getConfig().source).toBe("/dev/video3");
		expect(getConfig().source_stable_id).toBe(RODE_STABLE);
	});

	test("a selection with no stable identity CLEARS a stale anchor", async () => {
		// Switching from an anchored USB camera to a coarse/unidentified source
		// must not leave the previous device's anchor governing the new pick.
		procedureView = sourcesFrom(preDevices(), "/dev/video3", []);
		await call(
			setConfigProcedure,
			{ source: "/dev/video3" },
			{ context: makeContext() },
		);
		expect(getConfig().source_stable_id).toBe(RODE_STABLE);

		procedureView = sourcesFrom(
			[captureDevice("/dev/video0", "hdmi", { display_name: HDMI_NAME })],
			"/dev/video0",
			[],
		);
		const saved = await call(
			setConfigProcedure,
			{ source: "/dev/video0" },
			{ context: makeContext() },
		);

		expect(saved.success).toBe(true);
		expect(getConfig().source).toBe("/dev/video0");
		expect(getConfig().source_stable_id).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// A pick made before the engine says which camera has the number
// ---------------------------------------------------------------------------

describe("a camera picked while the engine does not say which one it is", () => {
	/** Two cameras with one name and one serial, as the engine lists them. */
	const osmo = (usbPort: string) => (number: number) => ({
		...captureDevice(`/dev/video${number}`, "uvc_h264", {
			display_name: OSMO_NAME,
			stable_id: OSMO_STABLE,
		}),
		physical_group_id: `usb:${usbPort}`,
	});
	const chosen = osmo("5-1");
	const twin = osmo("5-4");
	const CHOSEN = `${OSMO_STABLE}@fc880000.usb-1`;
	const TWIN = `${OSMO_STABLE}@fc880000.usb-4`;

	/** CeraUI's own scan sees numbers and names only. */
	const scanned = (...numbers: number[]) =>
		numbers.map((number) =>
			captureDevice(`/dev/video${number}`, "usb", { display_name: OSMO_NAME }),
		);
	const engine = (listed: CaptureDevice[] | undefined) => ({
		fetchEngineDevices: async () => {
			if (listed === undefined) throw new Error("the engine is away");
			return { devices: listed };
		},
	});
	const save = (input: StreamingSetConfigInput) =>
		call(setConfigProcedure, input, { context: makeContext() });

	let ports: ReturnType<typeof usbSockets>;
	// Test files that run at the same time share the default settings file.
	const sharedFile = getConfigFilePath();
	let directory: string;

	beforeEach(async () => {
		directory = mkdtempSync(join(tmpdir(), "late-identity-"));
		setConfigFilePath(join(directory, "config.json"));
		resetConfig();
		ports = usbSockets();
		ports.plug([
			"platform/fc880000.usb/usb5/5-1",
			"platform/fc880000.usb/usb5/5-4",
		]);
		setStreamingProcedureDepsForTest({
			validatePersistedPipeline: () => ({ valid: true }),
		});
		await seedCaps(["composition", "composition-geometry"]);
		// The two have been told apart before.
		await realSources.refreshSourcesForHotplug(
			scanned(1, 3),
			engine([chosen(1), twin(3)]),
		);
	});
	afterEach(() => {
		resetConfig();
		getConfig().twin_cameras = undefined;
		getConfig().composition = undefined;
		setStreamingProcedureDepsForTest(null);
		ports.close();
		setConfigFilePath(sharedFile);
		rmSync(directory, { recursive: true, force: true });
	});

	for (const [engineState, answer] of [
		["is away", undefined],
		["has not listed it yet", []],
	] as const)
		test(`the engine ${engineState}: its next list completes the choice, and the twin is not used`, async () => {
			await realSources.refreshSourcesForHotplug(
				scanned(1),
				engine(answer && [...answer]),
			);
			expect(await save({ source: "/dev/video1" })).toMatchObject({
				success: true,
			});
			expect(getConfig().source_stable_id).toBeUndefined();

			await realSources.recheckSourceSignals(scanned(1), engine([chosen(1)]));
			expect(getConfig().source_stable_id).toBe(CHOSEN);

			await realSources.refreshSourcesForHotplug(scanned(1), engine([twin(1)]));
			const { source = "", source_stable_id, last_seen_devices } = getConfig();
			expect(
				realSources.resolveSourceRouting(
					source,
					realSources.getSourcesMessage().sources,
					last_seen_devices,
					source_stable_id,
				),
			).toEqual({ ok: false, error: realSources.SOURCE_TAKEN_OVER_ERROR });
		});

	test("the second camera of a layout gets its identity too", async () => {
		await realSources.refreshSourcesForHotplug(
			scanned(1, 3),
			engine(undefined),
		);
		await save({ source: "/dev/video1" });
		expect(
			await save({
				composition: {
					secondary_input_id: "/dev/video3",
					layout: "pip-top-right",
					alpha: 1,
				},
			}),
		).toMatchObject({ success: true });

		await realSources.recheckSourceSignals(
			scanned(1, 3),
			engine([chosen(1), twin(3)]),
		);
		expect(getConfig()).toMatchObject({
			source_stable_id: CHOSEN,
			composition: { secondary_stable_id: TWIN },
		});
	});

	const pickNameless = async () => {
		await realSources.refreshSourcesForHotplug(scanned(1), engine([]));
		await save({ source: "/dev/video1" });
		expect(getConfig().source_stable_id).toBeUndefined();
	};

	test("a preview opened before the next list does not lose the choice", async () => {
		await pickNameless();
		// The preview takes the camera from the kernel. Only the engine lists it now.
		await realSources.refreshSourcesForHotplug([], engine([chosen(1)]));
		expect(getConfig().source_stable_id).toBe(CHOSEN);
	});

	test("nor does it when the regular list answers before the one for that change", async () => {
		await pickNameless();
		const { promise: asked, resolve: answer } = Promise.withResolvers<void>();
		const opened = realSources.refreshSourcesForHotplug([], {
			fetchEngineDevices: async () => {
				await asked;
				return { devices: [chosen(1)] };
			},
		});
		await realSources.recheckSourceSignals([], engine([chosen(1)]));
		answer();
		await opened;
		expect(getConfig().source_stable_id).toBe(CHOSEN);
	});

	test("picking its number again means the camera that has it by then", async () => {
		await pickNameless();
		await realSources.recheckSourceSignals(scanned(1), engine([chosen(1)]));
		expect(realSources.lateIdentity("/dev/video1")).toBe(CHOSEN);

		await realSources.refreshSourcesForHotplug([], engine([]));
		await pickNameless();
		expect(realSources.lateIdentity("/dev/video1")).toBeUndefined();
		await realSources.recheckSourceSignals(scanned(1), engine([twin(1)]));
		expect(getConfig().source_stable_id).toBe(TWIN);
	});

	test("so does a live change to its number, also when nobody could name that camera", async () => {
		await pickNameless();
		await realSources.recheckSourceSignals(scanned(1), engine([chosen(1)]));
		realSources.noteSourceSelectionWrite("/dev/video1", { stableId: null });

		expect(realSources.lateIdentity("/dev/video1")).toBeUndefined();
		expect(getConfig().source_stable_id).toBeUndefined();
	});

	describe("and the engine leaves the question about that preview unanswered", () => {
		const CHOSEN_PORT = "platform/fc880000.usb/usb5/5-1";
		const TWIN_PORT = "platform/fc880000.usb/usb5/5-4";
		beforeEach(async () => {
			ports.plug([CHOSEN_PORT, TWIN_PORT], [[CHOSEN_PORT, "video1"]]);
			await pickNameless();
		});
		const unanswered = (paths: string[]) => {
			ports.plug(paths);
			return realSources.refreshSourcesForHotplug([], engine(undefined));
		};

		test("the next answer completes the choice", async () => {
			await unanswered([CHOSEN_PORT, TWIN_PORT]);
			expect(getConfig().source_stable_id).toBeUndefined();

			await realSources.recheckSourceSignals([], engine([chosen(1)]));
			expect(getConfig().source_stable_id).toBe(CHOSEN);
		});

		test("a camera pulled then is not mixed up with the next one", async () => {
			await unanswered([TWIN_PORT]);
			ports.plug([CHOSEN_PORT, TWIN_PORT], [[TWIN_PORT, "video1"]]);

			await realSources.recheckSourceSignals(scanned(1), engine([twin(1)]));
			await realSources.recheckSourceSignals(scanned(1), engine([chosen(1)]));
			expect(getConfig().source_stable_id).toBe("unplugged:/dev/video1");
		});

		test("another one that gets its number meanwhile is not taken for it", async () => {
			await unanswered([CHOSEN_PORT, TWIN_PORT]);
			ports.plug([CHOSEN_PORT, TWIN_PORT], [[TWIN_PORT, "video1"]]);

			await realSources.recheckSourceSignals(scanned(1), engine([twin(1)]));
			expect(getConfig().source_stable_id).toBeUndefined();
		});
	});

	test("a camera gone from the kernel that the engine cannot be using is not mixed up with the next one", async () => {
		await pickNameless();
		const mjpeg = (row: CaptureDevice) => ({ ...row, kind: "mjpeg" as const });
		await realSources.refreshSourcesForHotplug([], engine([mjpeg(chosen(1))]));
		await realSources.refreshSourcesForHotplug(
			scanned(1),
			engine([mjpeg(twin(1))]),
		);
		expect(getConfig().source_stable_id).toBeUndefined();
	});

	test("a camera that takes the number while the engine still answers is not mixed up with the chosen one", async () => {
		await pickNameless();
		const { promise: asked, resolve: answer } = Promise.withResolvers<void>();
		const pulled = realSources.refreshSourcesForHotplug([], {
			fetchEngineDevices: async () => {
				await asked;
				return { devices: [chosen(1)] };
			},
		});
		await realSources.refreshSourcesForHotplug(scanned(1), engine([twin(1)]));
		answer();
		await pulled;
		await realSources.recheckSourceSignals(scanned(1), engine([twin(1)]));
		expect(getConfig().source_stable_id).toBeUndefined();
	});

	test("a camera switched to live gets its identity from the next list", async () => {
		await realSources.refreshSourcesForHotplug(scanned(1), engine([]));
		applySwitchInputFollow("/dev/video1", {
			success: true,
			active_input: "/dev/video1",
			gap_ms: 1,
		});
		expect(getConfig()).toMatchObject({ source: "/dev/video1" });
		expect(getConfig().source_stable_id).toBeUndefined();

		await realSources.recheckSourceSignals(scanned(1), engine([chosen(1)]));
		expect(getConfig().source_stable_id).toBe(CHOSEN);
	});

	test("the identity waits for a settings change that is still being written", async () => {
		await pickNameless();
		await duringInputSwitch(async () => {
			await realSources.recheckSourceSignals(scanned(1), engine([chosen(1)]));
			expect(getConfig().source_stable_id).toBeUndefined();
		});
		// The same list again, so nothing but the identity is new in the settings file.
		await realSources.recheckSourceSignals(scanned(1), engine([chosen(1)]));
		expect(getConfig().source_stable_id).toBe(CHOSEN);
		expect(await Bun.file(getConfigFilePath()).json()).toMatchObject({
			source_stable_id: CHOSEN,
		});
	});

	test("a camera that was pulled before the engine answers is not mixed up with the next one", async () => {
		await realSources.refreshSourcesForHotplug(scanned(1), engine(undefined));
		await save({ source: "/dev/video1" });
		await realSources.refreshSourcesForHotplug([], engine(undefined));
		await realSources.refreshSourcesForHotplug(scanned(1), engine(undefined));

		await realSources.recheckSourceSignals(scanned(1), engine([twin(1)]));
		expect(getConfig().source_stable_id).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// The repro: a live node path owned by a DIFFERENT device
// ---------------------------------------------------------------------------

describe("W4A4-F5 — a live node path is verified against the anchor", () => {
	beforeEach(resetConfig);
	afterEach(resetConfig);

	test("the crossed renumber routes the ANCHORED camera, never the one that inherited the node", () => {
		const remembered = crossedSnapshots();
		const view = sourcesFrom(crossedDevices(), "/dev/video3", remembered);

		// Pre-fix this returned `/dev/video3` — a live path, so the identity layer
		// never ran — and the engine was handed the Osmo.
		expect(
			realSources.resolveSourceIdentity(
				"/dev/video3",
				view,
				remembered,
				RODE_STABLE,
			),
		).toBe("/dev/video1");

		const routed = realSources.resolveSourceRouting(
			"/dev/video3",
			view,
			remembered,
			RODE_STABLE,
		);
		expect(routed.ok).toBe(true);
		if (!routed.ok) return;
		// The RØDE's bridge, not the Osmo's `libuvch264`.
		expect(routed.pipeline).toBe("usb_mjpeg");
		expect(routed.selected_video_input).toBe("/dev/video1");
	});

	test("an anchored device that is GONE surfaces a typed takeover, never the wrong camera", () => {
		const remembered = crossedSnapshots();
		const view = sourcesFrom(osmoOnlyDevices(), "/dev/video3", remembered);

		const routed = realSources.resolveSourceRouting(
			"/dev/video3",
			view,
			remembered,
			RODE_STABLE,
		);

		expect(routed.ok).toBe(false);
		if (routed.ok) return;
		expect(routed.error).toBe(realSources.SOURCE_TAKEN_OVER_ERROR);
	});

	test("the reconciler PERSISTS the anchored migration across the crossed renumber", () => {
		const remembered = crossedSnapshots();
		const config = getConfig();
		config.source = "/dev/video3";
		config.source_stable_id = RODE_STABLE;
		config.selected_video_input = "/dev/video3";
		config.last_seen_devices = remembered;

		// A committed engine view (so F10a's compare-and-set authorizes the write).
		realSources.applyObservedEngineDevices(crossedDevices());
		const view = sourcesFrom(crossedDevices(), "/dev/video3", remembered);

		expect(realSources.reconcileConfiguredSourceIdentity(view)).toBe(true);
		expect(getConfig().source).toBe("/dev/video1");
		expect(getConfig().selected_video_input).toBe("/dev/video1");
		// The anchor is the operator's word about HARDWARE — a node-path migration
		// never rewrites it.
		expect(getConfig().source_stable_id).toBe(RODE_STABLE);
	});

	test("the anchored camera RETURNING after the takeover is reconciled by the periodic recheck", async () => {
		// Board-measured (2026-07-31): the hotplug refresh fired while only the
		// INHERITOR was enumerated — correctly refusing to migrate — and the
		// anchored camera came back seconds later with no further device-SET
		// change, so nothing re-asked. The 5 s signal recheck is the only
		// periodic re-poke, so it has to be what closes that window.
		await seedCaps();
		const remembered = crossedSnapshots();
		const config = getConfig();
		config.source = "/dev/video3";
		config.source_stable_id = RODE_STABLE;
		config.selected_video_input = "/dev/video3";
		config.last_seen_devices = remembered;

		// (1) The takeover moment: only the Osmo is back, holding the operator's
		//     node. Nothing may migrate — there is nowhere honest to migrate TO.
		realSources.applyObservedEngineDevices(osmoOnlyDevices());
		expect(
			realSources.reconcileConfiguredSourceIdentity(
				sourcesFrom(osmoOnlyDevices(), "/dev/video3", remembered),
			),
		).toBe(false);
		expect(getConfig().source).toBe("/dev/video3");

		// (2) The RØDE re-enumerates on a new node, seen only by the recheck.
		await realSources.recheckSourceSignals(crossedDevices(), {
			fetchEngineDevices: async () => ({
				devices: [
					{
						input_id: "/dev/video1",
						device_path: "/dev/video1",
						display_name: RODE_NAME,
						media_class: "video",
						kind: "mjpeg",
						stable_id: RODE_STABLE,
					},
					{
						input_id: "/dev/video3",
						device_path: "/dev/video3",
						display_name: OSMO_NAME,
						media_class: "video",
						kind: "uvc_h264",
						stable_id: OSMO_STABLE,
					},
				],
			}),
		});

		expect(getConfig().source).toBe("/dev/video1");
		expect(getConfig().source_stable_id).toBe(RODE_STABLE);
	});

	test("preview follows the anchor instead of previewing the wrong camera", () => {
		const remembered = crossedSnapshots();
		const view = sourcesFrom(crossedDevices(), "/dev/video3", remembered);
		const frame = JSON.stringify({
			action: "start",
			tier: "mse",
			input_id: "/dev/video3",
		});

		const sent = resolvePreviewStartFrame(frame, (id) =>
			realSources.resolveSourceIdentity(id, view, remembered, RODE_STABLE),
		);

		expect(sent).not.toBeNull();
		expect(JSON.parse(sent?.frame as string).input_id).toBe("/dev/video1");
	});

	test("preview REFUSES a taken-over start rather than opening the inheritor", () => {
		// The proof vector from the drill: 45 healthy-looking frames of a camera
		// the operator did not choose. A refusal here is what turns that into the
		// typed `source-unavailable` band.
		const resolver = () => null;
		const frame = JSON.stringify({
			action: "start",
			tier: "mse",
			input_id: "/dev/video3",
		});

		expect(resolvePreviewStartFrame(frame, resolver)).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Regression controls — the fix must cost nothing that already worked
// ---------------------------------------------------------------------------

describe("W4A4-F5 — controls: anchored resolution must not weaken renumber", () => {
	beforeEach(resetConfig);
	afterEach(resetConfig);

	test("a genuine SAME-identity renumber still migrates under an anchor", () => {
		// The device the operator chose simply moved. Todos 12/13 protect this.
		const remembered = [
			lastSeen("/dev/video2", "mjpeg", "usb_mjpeg", {
				displayName: RODE_NAME,
				devicePath: "/dev/video2",
				stableId: RODE_STABLE,
				previousIds: ["/dev/video3"],
			}),
		];
		const devices = [
			captureDevice("/dev/video2", "mjpeg", {
				display_name: RODE_NAME,
				stable_id: RODE_STABLE,
			}),
		];
		const view = sourcesFrom(devices, "/dev/video3", remembered);

		expect(
			realSources.resolveSourceIdentity(
				"/dev/video3",
				view,
				remembered,
				RODE_STABLE,
			),
		).toBe("/dev/video2");
	});

	test("an ANCHORLESS legacy config behaves byte-identically to before the fix", () => {
		const remembered = crossedSnapshots();
		const view = sourcesFrom(crossedDevices(), "/dev/video3", remembered);

		// No anchor: the live path short-circuits exactly as it always did.
		expect(
			realSources.resolveSourceIdentity("/dev/video3", view, remembered),
		).toBe("/dev/video3");
		expect(
			realSources.resolveSourceRouting("/dev/video3", view, remembered).ok,
		).toBe(true);
	});

	test("an anchored path still held by its OWN device resolves unchanged", () => {
		const remembered = crossedSnapshots();
		const view = sourcesFrom(preDevices(), "/dev/video3", remembered);

		expect(
			realSources.resolveSourceIdentity(
				"/dev/video3",
				view,
				remembered,
				RODE_STABLE,
			),
		).toBe("/dev/video3");
	});

	test("a live row the engine gives NO stable id for is never overruled by an anchor", () => {
		// Fail-open: an engine that cannot vouch for the device's identity is not
		// evidence that the path was taken over.
		const devices = [
			captureDevice("/dev/video3", "mjpeg", { display_name: RODE_NAME }),
		];
		const view = sourcesFrom(devices, "/dev/video3", []);

		expect(
			realSources.resolveSourceIdentity("/dev/video3", view, [], RODE_STABLE),
		).toBe("/dev/video3");
	});

	test("a TRUE unplug still yields the lost row, not a takeover", () => {
		const remembered = [
			lastSeen("/dev/video3", "mjpeg", "usb_mjpeg", {
				displayName: RODE_NAME,
				devicePath: "/dev/video3",
				stableId: RODE_STABLE,
			}),
		];
		const view = sourcesFrom([], "/dev/video3", remembered);

		const routed = realSources.resolveSourceRouting(
			"/dev/video3",
			view,
			remembered,
			RODE_STABLE,
		);
		expect(routed.ok).toBe(false);
		if (routed.ok) return;
		expect(routed.error).toBe(realSources.SOURCE_LOST_ERROR);
	});
});
