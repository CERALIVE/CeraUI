import { afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import type { UpdateSettings, UpdateState } from "@ceraui/rpc/schemas";
import {
	checkUpdatesNow,
	getOrchestratorState,
	installUpdatesNow,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import {
	quarantineDirs,
	testQuarantine,
} from "./helpers/orchestrator-runtime-harness.ts";
import { manifest } from "./helpers/orchestrator-runtime-os-scheduler.ts";
import {
	COPY_MINUTES,
	MINUTE,
	powerLossDevice,
	removePowerLossDevices,
} from "./helpers/slot-sync-power-loss.ts";

const DEFAULT_SETTINGS: UpdateSettings = {
	packagesAuto: true,
	systemAuto: true,
	schedule: { mode: "any-idle", start: "03:00", end: "05:00" },
	channel: "stable",
	allowPackagesOverCellular: true,
	allowSystemOverCellular: false,
};
const PACKAGE_UPDATE: UpdateState = {
	kind: "available",
	identity: { packages: ["cerastream"], version: "2026.12.3" },
	package_count: 1,
	actionable_count: 1,
	packages: [
		{
			name: "cerastream",
			version: "2026.12.3",
			layer: "app",
			actionable: true,
		},
	],
};

afterEach(async () => {
	await removePowerLossDevices();
	for (const dir of quarantineDirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});

/** The mirror CeraUI started was cut off by a power loss, and an update is
 * already published when the device comes back. */
async function afterPowerLoss(found: {
	readonly os?: boolean;
	readonly packages?: boolean;
	readonly settings?: Partial<UpdateSettings>;
	readonly cellularOnly?: boolean;
	readonly installWindow?: boolean;
}) {
	const order: string[] = [];
	const device = await powerLossDevice(initialOrchestratorState(0), {
		isStreamLive: () => false,
		random: () => 0.5,
		quarantine: testQuarantine(),
		isIdle: async () => found.installWindow ?? true,
		onlyMeteredCandidateExists: async () => found.cellularOnly ?? false,
		loadSettings: async () => ({ ...DEFAULT_SETTINGS, ...found.settings }),
		loadCapabilities: async () => ({
			mode: "capable",
			features: ["apt-all-packages", "slot-sync", "rauc-verity-streaming"],
		}),
		runPackageCheck: async () => null,
		getPackageInstallWireState: () =>
			found.packages ? PACKAGE_UPDATE : { kind: "idle" },
		startPackageInstall: () => {
			order.push("packages");
			device.world.receipt = {
				...device.world.receipt,
				statusSha256: "c".repeat(64),
			};
			return { started: true };
		},
		checkOsManifest: async () => ({
			available: found.os ?? false,
			rateLimited: false,
			failed: false,
			reason: "",
			...(found.os ? { manifest } : {}),
		}),
		stageOs: async () => {
			order.push("os");
		},
	});
	await device.boot();
	expect(device.world.copyStarts).toHaveLength(1);
	await device.boot();
	const back = device.world.now;
	return {
		...device,
		order,
		/** Minutes from power returning to the start of the repair copy. */
		repairedAfter: () => {
			const started = device.world.copyStarts[1];
			return started === undefined ? null : (started - back) / MINUTE;
		},
	};
}

// The run is judged lost after 90 s, then waits 15 minutes; ticks are a minute apart.
const REPAIR_MINUTE = 17;
const SETTLED = REPAIR_MINUTE + COPY_MINUTES + 5;

test("an OS update that may only install at night does not starve the repair", async () => {
	const d = await afterPowerLoss({
		os: true,
		installWindow: false,
		settings: { schedule: { mode: "window", start: "03:00", end: "05:00" } },
	});
	await d.run(SETTLED);
	expect(d.repairedAfter()).toBe(REPAIR_MINUTE);
	expect(d.world.spare).toBe("good");
	expect(getOrchestratorState().phase).toBe("os-available");
	expect(d.order).toEqual([]);
});

test("an operator check repairs first instead of parking an OS update in front", async () => {
	const d = await afterPowerLoss({
		os: true,
		settings: { packagesAuto: false, systemAuto: false },
	});
	await d.run(5);
	expect(await checkUpdatesNow()).toEqual({ started: true });
	expect(getOrchestratorState().phase).toBe("syncing");
	expect(d.repairedAfter()).toBe(5);
	await d.run(COPY_MINUTES + 2);
	expect(d.world.spare).toBe("good");
	expect(d.world.copyStarts).toHaveLength(2);
	// With the spare slot back, the same button checks for updates again.
	expect(await checkUpdatesNow()).toEqual({ started: true });
	expect(getOrchestratorState().phase).toBe("os-available");
	expect(d.order).toEqual([]);
});

test("an OS update waiting for cellular approval does not delay the repair", async () => {
	const d = await afterPowerLoss({ os: true, cellularOnly: true });
	await d.run(SETTLED);
	expect(d.repairedAfter()).toBe(REPAIR_MINUTE);
	expect(d.world.spare).toBe("good");
	expect(getOrchestratorState().phase).toBe("os-available");
	expect(d.order).toEqual([]);
});

test("packages install only after the repair, never onto the only good system", async () => {
	const d = await afterPowerLoss({ packages: true });
	await d.run(REPAIR_MINUTE - 1);
	for (const input of [
		undefined,
		{ scope: "packages" },
		{ scope: "kernel" },
	] as const)
		expect((await installUpdatesNow(input)).started).toBe(false);
	expect(d.order).toEqual([]);
	await d.run(1 + COPY_MINUTES);
	expect(d.repairedAfter()).toBe(REPAIR_MINUTE);
	expect(d.world.spare).toBe("good");
	expect(d.order).toEqual([]);
	await d.run(5);
	expect(d.order).toEqual(["packages"]);
});
