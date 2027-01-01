import { afterEach, expect, jest, test } from "bun:test";
import {
	getUpdateState,
	isUpdating,
	resetSoftwareUpdateSizeRunner,
	runUpdateDiscoveryAndReport,
	setSoftwareUpdateSizeRunner,
	startSoftwareUpdate,
	triggerManualUpdateCheck,
} from "../modules/system/software-updates.ts";
import {
	defaultOrchestratorRuntimeDeps,
	getOrchestratorState,
	installUpdatesNow,
	runOrchestratorTick,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	cleanScopedFixture,
	movePhase,
	scopedFixture,
} from "./helpers/package-scoped-install.ts";
import { updateHarness } from "./software-updates-preflight-harness.ts";

afterEach(() => {
	resetSoftwareUpdateSizeRunner();
	cleanScopedFixture();
});

function tracked(packagesAuto = false, idle = () => true) {
	return scopedFixture({
		startPackageInstall: defaultOrchestratorRuntimeDeps.startPackageInstall,
		getPackageInstallWireState: getUpdateState,
		loadSettings: async () => ({
			packagesAuto,
			systemAuto: false,
			schedule: { mode: "any-idle", start: "03:00", end: "05:00" },
			channel: "stable",
			allowPackagesOverCellular: false,
			allowSystemOverCellular: false,
		}),
		isIdle: async () => idle(),
	});
}

const packages = { scope: "packages" } as const;

test.each([
	["scoped", packages, true],
	["unscoped", undefined, false],
] as const)("%s refusal allows one retry", async (_, input, recheck) => {
	await using h = await updateHarness();
	const { quarantine } = tracked();
	h.failure = "insufficient_space";
	expect(await installUpdatesNow(input)).toEqual({ started: true });
	await h.check();
	expect(getUpdateState()).toEqual({
		kind: "update_preflight_failed",
		preflight_reason: "insufficient_space",
	});
	if (recheck) {
		// Packages Retry checks first, before the orchestrator has polled.
		setSoftwareUpdateSizeRunner(async () => null);
		expect(triggerManualUpdateCheck()).toBe(true);
		await h.check();
		expect(getUpdateState().kind).toBe("available");
	}
	await runOrchestratorTick();
	await runOrchestratorTick();
	expect(isUpdating()).toBe(false);
	expect(h.launches).toEqual([]);
	expect((await quarantine.read()).failedCommits).toEqual([]);

	h.next();
	h.failure = undefined;
	const phase = getOrchestratorState().phase;
	const retry = await installUpdatesNow(input);
	expect({ phase, retry }).toEqual({
		phase: "available",
		retry: { started: true },
	});
	expect(await installUpdatesNow(input)).toEqual({
		started: false,
		reason: "busy",
	});
	await h.check();
	expect(h.launches).toHaveLength(1);
});

test("legacy preflight cannot release a tracked commit", async () => {
	await using h = await updateHarness();
	tracked();
	movePhase("committing");
	h.failure = "probe_failed";
	expect(startSoftwareUpdate()).toEqual({ started: true });
	await h.check();
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("committing");
	expect(h.launches).toEqual([]);
});

test("late refusal cannot release a replacement download or commit", async () => {
	const refusals: Array<() => void> = [];
	scopedFixture({
		startPackageInstall: (tracking) => {
			if (tracking) refusals.push(tracking.refused);
			return { started: true };
		},
	});
	await installUpdatesNow(packages);
	movePhase("available");
	await installUpdatesNow(packages);
	expect(refusals).toHaveLength(2);
	refusals[0]?.();
	expect(getOrchestratorState().phase).toBe("downloading");
	movePhase("committing");
	refusals[1]?.();
	expect(getOrchestratorState().phase).toBe("committing");
});

test("a discovery-deferred retry owns only its own preflight", async () => {
	await using h = await updateHarness();
	tracked();
	h.failure = "statfs_failed";
	expect(startSoftwareUpdate()).toEqual({ started: true });
	await h.check();
	h.next();
	const release = Promise.withResolvers<null>();
	setSoftwareUpdateSizeRunner(() => release.promise);
	jest.useFakeTimers();
	try {
		const discovery = runUpdateDiscoveryAndReport();
		const start = await installUpdatesNow(packages);
		release.resolve(null);
		await discovery;
		expect(start).toEqual({ started: true });
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("downloading");
		expect(isUpdating()).toBe(false);
		expect(startSoftwareUpdate()).toEqual({
			started: false,
			reason: "already_updating",
		});
		jest.advanceTimersByTime(3000);
		expect(isUpdating()).toBe(true);
	} finally {
		jest.useRealTimers();
	}
	await h.check();
	expect(getOrchestratorState().phase).toBe("available");
	expect(h.launches).toEqual([]);
});

test("automatic retry still waits for the idle gate", async () => {
	await using h = await updateHarness();
	let idle = false;
	tracked(true, () => idle);
	h.failure = "pre_clean_failed";
	expect(await installUpdatesNow()).toEqual({ started: true });
	await h.check();
	await runOrchestratorTick();
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("awaiting-idle");
	expect(isUpdating()).toBe(false);
	idle = true;
	h.next();
	await runOrchestratorTick();
	expect(isUpdating()).toBe(true);
	await h.check();
	expect(getOrchestratorState().phase).toBe("available");
	expect(h.launches).toEqual([]);
});
