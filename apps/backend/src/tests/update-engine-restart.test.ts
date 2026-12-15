import {
	afterEach,
	beforeEach,
	expect,
	setSystemTime,
	spyOn,
	test,
} from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as remote from "../modules/remote-control/command-router.ts";
import {
	getIdleMemory,
	noteStartLeaseEnded,
	noteUiHeartbeat,
	setIdleStateFilePathForTest,
} from "../modules/system/idle-state.ts";
import { setStreamLivenessSourceForTest } from "../modules/system/stream-liveness-source.ts";
import {
	loadOrchestratorState,
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import { UpdateQuarantine } from "../modules/system/update-orchestrator/quarantine.ts";
import {
	defaultOrchestratorRuntimeDeps,
	getOrchestratorState,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import { reconcileStaleUnits } from "../modules/system/update-orchestrator/stale-services.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import * as preview from "../modules/ui/preview-proxy.ts";
import { INSTALLING_WIRE } from "./helpers/orchestrator-download-inputs.ts";
import { acquireTestOsStageControl } from "./helpers/os-stage-test-control.ts";

const { bootAt } = getIdleMemory();
let root: string;
let quarantine: UpdateQuarantine;
let installing = false;
let windowClosed = false;
const restarted: string[] = [];

async function stale(pid: string, name: string) {
	const dir = join(root, pid);
	await mkdir(dir);
	await writeFile(
		join(dir, "maps"),
		`1000-2000 r-xp 0 00:01 1 /usr/bin/${name} (deleted)\n`,
	);
	await writeFile(join(dir, "cgroup"), `0::/system.slice/${name}.service\n`);
}

beforeEach(async () => {
	setSystemTime(bootAt + 60_000);
	root = await mkdtemp(join(tmpdir(), "engine-restart-"));
	setIdleStateFilePathForTest(join(root, "idle.json"));
	setOrchestratorStateFilePathForTest(join(root, "agent.json"));
	setStreamLivenessSourceForTest(() => "idle");
	quarantine = new UpdateQuarantine(join(root, "quarantine.json"));
	await quarantine.savePending([{ name: "cerastream", version: "2026.12.0" }]);
	saveOrchestratorState({
		...initialOrchestratorState(bootAt - 1),
		phase: "restarting-services",
	});
	await stale("42", "cerastream");
	await startUpdateOrchestrator({
		...defaultOrchestratorRuntimeDeps,
		quarantine,
		observeCredentials: async () => {},
		readPackageAttempt: async () => undefined,
		publishWireState: () => {},
		acquireOsStageControl: acquireTestOsStageControl,
		loadSettings: async () => ({
			packagesAuto: false,
			systemAuto: false,
			schedule: {
				mode: windowClosed ? "window" : "any-idle",
				start: "03:00",
				end: "03:00",
			},
			channel: "stable",
			allowPackagesOverCellular: false,
			allowSystemOverCellular: false,
		}),
		getPackageInstallWireState: () =>
			installing ? INSTALLING_WIRE : { kind: "idle" },
		restartStale: (isIdle, transactionRunning) =>
			reconcileStaleUnits({
				procRoot: root,
				isIdle,
				transactionRunning,
				restart: async (unit) => {
					restarted.push(unit);
				},
				recommend: () => {},
			}),
	});
});

afterEach(async () => {
	resetOrchestratorRuntimeForTest();
	setStreamLivenessSourceForTest(null);
	setOrchestratorStateFilePathForTest(null);
	setIdleStateFilePathForTest(null);
	setSystemTime();
	installing = false;
	windowClosed = false;
	restarted.length = 0;
	await rm(root, { recursive: true, force: true });
});

test("a committed engine update finishes during the first minute despite dashboard heartbeats", async () => {
	expect(getOrchestratorState().phase).toBe("restarting-services");
	for (const offset of [0, 30_000, 60_000]) noteUiHeartbeat(bootAt + offset);
	await runOrchestratorTick();
	expect(restarted).toEqual(["cerastream.service"]);
	expect(await quarantine.readPending()).toEqual([]);
	expect((await loadOrchestratorState())?.phase).toBe("settled");
	await runOrchestratorTick();
	expect((await loadOrchestratorState())?.phase).toBe("idle");
});

async function expectDeferred() {
	await runOrchestratorTick();
	expect(restarted).toEqual([]);
	expect(getOrchestratorState().phase).toBe("restarting-services");
	expect(await quarantine.readPending()).toHaveLength(1);
}

for (const liveness of ["streaming", "unknown"] as const) {
	test(`engine restart waits while stream liveness is ${liveness}`, async () => {
		setStreamLivenessSourceForTest(() => liveness);
		await expectDeferred();
	});
}

test("an active preview defers the engine restart", async () => {
	using _preview = spyOn(preview, "getActivePreviewProxyCount").mockReturnValue(
		1,
	);
	await expectDeferred();
});

test("recent remote control defers the engine restart", async () => {
	using _remote = spyOn(remote, "getLastRemoteCommandAt").mockReturnValue(
		bootAt,
	);
	await expectDeferred();
});

test("a recent Start lease defers the engine restart", async () => {
	noteStartLeaseEnded(bootAt);
	await expectDeferred();
});

test("a running installer defers the engine restart", async () => {
	installing = true;
	await expectDeferred();
});

test("the engine restart respects the maintenance window", async () => {
	windowClosed = true;
	await expectDeferred();
});

test("another stale service keeps the startup floor for both units", async () => {
	await stale("43", "ceralive");
	await expectDeferred();
});

test("an unrelated package update keeps the startup floor", async () => {
	await quarantine.savePending([{ name: "rsync" }]);
	await expectDeferred();
});

test("the idle window still starts at a real stream end before backend startup", async () => {
	const endedAt = bootAt - 5 * 60_000;
	await writeFile(
		join(root, "idle.json"),
		JSON.stringify({ lastStreamEndedAt: endedAt }),
	);
	setSystemTime(endedAt + 30 * 60_000 - 1_000);
	await expectDeferred();
	setSystemTime(endedAt + 30 * 60_000);
	await runOrchestratorTick();
	expect(restarted).toEqual(["cerastream.service"]);
});
