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
	noteStreamEnded,
	noteUiHeartbeat,
	setIdleStateFilePathForTest,
} from "../modules/system/idle-state.ts";
import * as updates from "../modules/system/software-updates.ts";
import { setStreamLivenessSourceForTest } from "../modules/system/stream-liveness-source.ts";
import {
	loadOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import { UpdateQuarantine } from "../modules/system/update-orchestrator/quarantine.ts";
import {
	defaultOrchestratorRuntimeDeps,
	getOrchestratorState,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import { reconcileStaleUnits } from "../modules/system/update-orchestrator/stale-services.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import * as preview from "../modules/ui/preview-proxy.ts";
import { INSTALLING_WIRE } from "./helpers/orchestrator-download-inputs.ts";
import { acquireTestOsStageControl } from "./helpers/os-stage-test-control.ts";

const { bootAt } = getIdleMemory();
const endedBeforeUpdate = bootAt - 31 * 60_000;
let root: string;
let quarantine: UpdateQuarantine;
let installing = false;
let windowClosed = false;
const restarted: string[] = [];
let onRestart: (unit: string) => void = () => {};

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
	root = await mkdtemp(join(tmpdir(), "engine-restart-"));
	setIdleStateFilePathForTest(join(root, "idle.json"));
	setOrchestratorStateFilePathForTest(join(root, "agent.json"));
	setStreamLivenessSourceForTest(() => "idle");
	quarantine = new UpdateQuarantine(join(root, "quarantine.json"));
	await quarantine.savePending([{ name: "cerastream", version: "2026.12.0" }]);
	await stale("42", "cerastream");
	noteStreamEnded(endedBeforeUpdate);
});

function commit(at = bootAt - 1) {
	setOrchestratorRuntimeDepsForTest({ now: () => at });
	setOrchestratorStateForTest({
		...initialOrchestratorState(at),
		phase: "committing",
	});
	using _install = spyOn(updates, "startSoftwareUpdate").mockImplementation(
		(success) => {
			success?.();
			return { started: true };
		},
	);
	defaultOrchestratorRuntimeDeps.startPackageInstall();
}

async function boot() {
	resetOrchestratorRuntimeForTest();
	setIdleStateFilePathForTest(join(root, "idle.json"));
	setSystemTime(bootAt + 60_000);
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
					onRestart(unit);
				},
				recommend: () => {},
			}),
	});
}

async function resume() {
	commit();
	await boot();
}

afterEach(async () => {
	resetOrchestratorRuntimeForTest();
	setStreamLivenessSourceForTest(null);
	setOrchestratorStateFilePathForTest(null);
	setIdleStateFilePathForTest(null);
	setSystemTime();
	installing = false;
	windowClosed = false;
	restarted.length = 0;
	onRestart = () => {};
	await rm(root, { recursive: true, force: true });
});

test("a committed engine update finishes during the first minute despite dashboard heartbeats", async () => {
	await resume();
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
		await resume();
		setStreamLivenessSourceForTest(() => liveness);
		await expectDeferred();
	});
}

test("an active preview defers the engine restart", async () => {
	await resume();
	using _preview = spyOn(preview, "getActivePreviewProxyCount").mockReturnValue(
		1,
	);
	await expectDeferred();
});

test("recent remote control defers the engine restart", async () => {
	await resume();
	using _remote = spyOn(remote, "getLastRemoteCommandAt").mockReturnValue(
		bootAt + 30_000,
	);
	await expectDeferred();
});

test("a recent Start lease defers the engine restart", async () => {
	await resume();
	noteStartLeaseEnded(bootAt + 30_000);
	await expectDeferred();
});

test("a running installer defers the engine restart", async () => {
	await resume();
	installing = true;
	await expectDeferred();
});

async function expectRestarted(...units: string[]) {
	await runOrchestratorTick();
	expect(restarted).toEqual(units);
	expect((await loadOrchestratorState())?.phase).toBe("settled");
}

test("a closed maintenance window does not keep Start blocked", async () => {
	await resume();
	windowClosed = true;
	await expectRestarted("cerastream.service");
});

test("another stale service restarts with the engine despite an open page", async () => {
	await resume();
	await stale("43", "ssh");
	noteUiHeartbeat(bootAt + 60_000);
	await expectRestarted("cerastream.service", "ssh.service");
});

test("an installer that starts during the idle check holds back every service", async () => {
	const held: string[] = [];
	let running = false;
	const done = await reconcileStaleUnits({
		units: ["cerastream.service", "ssh.service"],
		isIdle: async () => {
			running = true;
			return true;
		},
		transactionRunning: () => running,
		restart: async (unit) => {
			held.push(unit);
		},
		recommend: () => {},
	});
	expect(held).toEqual([]);
	expect(done).toBe(false);
});

test("a CeraUI that restarts itself finishes the remaining services afterwards", async () => {
	await resume();
	await stale("7", "ceralive");
	onRestart = (unit) => {
		if (unit === "ceralive.service") throw new Error("process ended");
	};
	await expect(runOrchestratorTick()).rejects.toThrow("process ended");
	expect(await quarantine.readPending()).toHaveLength(1);

	await rm(join(root, "7"), { recursive: true });
	await boot();
	await expectRestarted("ceralive.service", "cerastream.service");
});

test("the restart waits one minute after CeraUI starts", async () => {
	await resume();
	setSystemTime(bootAt + 59_000);
	await expectDeferred();
	setSystemTime(bootAt + 60_000);
	await expectRestarted("cerastream.service");
});

test("the restart waits one minute after a stream ends", async () => {
	await resume();
	noteStreamEnded(bootAt + 30_000);
	await expectDeferred();
	setSystemTime(bootAt + 90_000);
	await expectRestarted("cerastream.service");
});

test("a device that has not streamed yet does not wait longer", async () => {
	await resume();
	await rm(join(root, "idle.json"));
	await expectRestarted("cerastream.service");
});

test("an unreadable idle record cannot grant a restart", async () => {
	await resume();
	await writeFile(join(root, "idle.json"), "{");
	await expectDeferred();
});

test("a future stream end cannot prove idle", async () => {
	await resume();
	await writeFile(
		join(root, "idle.json"),
		JSON.stringify({ lastStreamEndedAt: bootAt + 60 * 60_000 }),
	);
	await expectDeferred();
});

test("clock rollback before backend startup withholds the restart", async () => {
	await resume();
	setSystemTime(bootAt - 1_000);
	await expectDeferred();
});

test("a restart left waiting by 2026.12.2 resumes from its saved state", async () => {
	commit();
	const path = join(root, "agent.json");
	const saved = await Bun.file(path).json();
	await writeFile(
		path,
		JSON.stringify({ ...saved, restartStreamEndedAt: endedBeforeUpdate }),
	);
	await boot();
	await expectRestarted("cerastream.service");
});
