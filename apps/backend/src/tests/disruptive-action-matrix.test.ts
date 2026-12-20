import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import * as configLoader from "../helpers/config-loader.ts";
import { createSeenCidStore } from "../modules/remote-control/command-idempotency.ts";
import { routeCommand } from "../modules/remote-control/command-router.ts";
import { buildControlContext } from "../modules/remote-control/control-context.ts";
import type { Command, Result } from "../modules/remote-control/protocol.ts";
import { resetSelfFencingState } from "../modules/remote-control/self-fencing.ts";
import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { PowerSubmissionError } from "../modules/system/disruptive-action-reservation.ts";
import { setStreamReconciliationCompletedForTest } from "../modules/system/stream-reconciliation-latch.ts";
import { pendingPackageSuccess } from "../modules/system/update-orchestrator/pending-success-fence.ts";
import {
	resetOrchestratorRuntimeForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	initialOrchestratorState,
	type OrchestratorPhase,
} from "../modules/system/update-orchestrator/types.ts";
import {
	dropUpdateReboot,
	noteUpdateReboot,
	UPDATE_REBOOT_FILE,
} from "../modules/system/update-reboot-note.ts";
import {
	poweroffProcedure,
	rebootProcedure,
	resetPowerCommandRunner,
	setPowerCommandRunner,
} from "../rpc/procedures/system.procedure.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";

// The contract, written independently of the gate: power is permitted only on
// confirmed idle stream evidence with no interruptible update work.
const streams = {
	streaming: () => updateStatus(true),
	idle: () => {},
	unknown: () => setStreamReconciliationCompletedForTest(false),
} as const;
const updates = {
	none: { interruptible: false, apply: () => {} },
	"os-staged receipt": {
		interruptible: false,
		apply: () => setPhase("os-staged"),
	},
	settled: { interruptible: false, apply: () => setPhase("settled") },
	downloading: { interruptible: true, apply: () => setPhase("downloading") },
	committing: { interruptible: true, apply: () => setPhase("committing") },
	"restarting-services": {
		interruptible: true,
		apply: () => setPhase("restarting-services"),
	},
	"os-staging": { interruptible: true, apply: () => setPhase("os-staging") },
	"kernel-downloading": {
		interruptible: true,
		apply: () => setPhase("kernel-downloading"),
	},
	"kernel-staging": {
		interruptible: true,
		apply: () => setPhase("kernel-staging"),
	},
	"kernel-staged": {
		interruptible: false,
		apply: () => setPhase("kernel-staged"),
	},
	"kernel-verifying": {
		interruptible: false,
		apply: () => setPhase("kernel-verifying"),
	},
	"kernel-succeeded": {
		interruptible: false,
		apply: () => setPhase("kernel-succeeded"),
	},
	"kernel-rolled-back": {
		interruptible: false,
		apply: () => setPhase("kernel-rolled-back"),
	},
	"kernel-failed": {
		interruptible: false,
		apply: () => setPhase("kernel-failed"),
	},
	syncing: { interruptible: true, apply: () => setPhase("syncing") },
	"success awaiting durability": {
		interruptible: true,
		apply: () => {
			const baseline = {
				...initialOrchestratorState(1),
				phase: "committing" as const,
			};
			pendingPackageSuccess.retain(baseline, {
				...baseline,
				phase: "restarting-services",
			});
		},
	},
} as const;

function setPhase(phase: OrchestratorPhase): void {
	setOrchestratorStateForTest({ ...initialOrchestratorState(1), phase });
}

const noted = () => existsSync(UPDATE_REBOOT_FILE);
useScratchWorkingDirectory();
const context = buildControlContext();
const saved = {
	NODE_ENV: process.env.NODE_ENV,
	MOCK_MODE: process.env.MOCK_MODE,
	MARKER: process.env.CERALIVE_STREAMING_MARKER,
};
let dir = "";
let local: string[] = [];

beforeEach(() => {
	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	dir = mkdtempSync(join(tmpdir(), "disruptive-matrix-"));
	process.env.CERALIVE_STREAMING_MARKER = join(dir, "streaming");
	setStreamReconciliationCompletedForTest(true);
	resetOrchestratorRuntimeForTest();
	updateStatus(false);
	updateStreamLifecycleState("idle");
	local = [];
	setPowerCommandRunner((command) => {
		local.push(command);
	});
});
afterEach(() => {
	if (saved.NODE_ENV === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = saved.NODE_ENV;
	if (saved.MOCK_MODE !== undefined) process.env.MOCK_MODE = saved.MOCK_MODE;
	if (saved.MARKER === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
	else process.env.CERALIVE_STREAMING_MARKER = saved.MARKER;
	resetPowerCommandRunner();
	resetSelfFencingState();
	dropUpdateReboot();
	resetOrchestratorRuntimeForTest();
	setStreamReconciliationCompletedForTest(true);
	updateStatus(false);
	rmSync(dir, { recursive: true, force: true });
});

async function runRemote(
	type: "system.reboot" | "device.factoryReset",
	standIn: "true" | "false" = "true",
): Promise<boolean> {
	const submitted: unknown[] = [];
	const safe = Bun.spawnSync([standIn]);
	const spawn = spyOn(Bun, "spawnSync").mockImplementation((argv) => {
		submitted.push(argv);
		return safe;
	});
	const frame: Command = {
		v: 1,
		kind: "command",
		type,
		cid: `matrix-${type}`,
		role: "owner",
	};
	const deps = {
		context,
		seenCids: createSeenCidStore(),
		sendResult: (_: Result) => true,
		sendDeliveryAck: () => true,
	};
	try {
		await routeCommand(frame, deps);
		await routeCommand({ ...frame, type: "self_fencing.confirm" }, deps);
		return submitted.length > 0;
	} finally {
		spawn.mockRestore();
	}
}

const actions = {
	"local reboot": async () =>
		(await call(rebootProcedure, undefined, { context })).success &&
		local.length > 0,
	"local poweroff": async () =>
		(await call(poweroffProcedure, undefined, { context })).success &&
		local.length > 0,
	"remote reboot": () => runRemote("system.reboot"),
	"remote factory reset": () => runRemote("device.factoryReset"),
} as const;

for (const [action, run] of Object.entries(actions)) {
	test.each([
		["idle", false],
		["settled", false],
		["os-activation-armed", true],
		["kernel-staged", true],
	] as const)(
		`${action} with update phase %s tells Start at boot what it was for`,
		async (phase, waits) => {
			setPhase(phase);
			expect(await run()).toBe(true);
			expect(noted()).toBe(waits && action.endsWith(" reboot"));
		},
	);
}

test.each(["local reboot", "local poweroff", "remote reboot"] as const)(
	"a later %s for no update replaces an earlier note",
	async (action) => {
		noteUpdateReboot();
		expect(await actions[action]()).toBe(true);
		expect(noted()).toBe(false);
	},
);

test("a failed second press keeps the note of the reboot already under way", async () => {
	setPhase("kernel-staged");
	expect(await actions["local reboot"]()).toBe(true);
	setPowerCommandRunner(() => {
		throw new PowerSubmissionError("reboot", 1);
	});
	expect(await actions["local reboot"]()).toBe(false);
	expect(noted()).toBe(true);
	expect(await runRemote("system.reboot", "false")).toBe(true);
	expect(noted()).toBe(true);
});

test("a failed reboot followed by Power Off leaves an ordinary power-on", async () => {
	setPhase("kernel-staged");
	setPowerCommandRunner((command) => {
		if (command === "reboot") throw new PowerSubmissionError(command, 1);
		local.push(command);
	});
	expect(await actions["local reboot"]()).toBe(false);
	expect(await actions["local poweroff"]()).toBe(true);
	expect(noted()).toBe(false);
});

test("a note that cannot be saved does not hold the reboot back", async () => {
	setPhase("kernel-staged");
	const write = spyOn(configLoader, "writeFileAtomicSync").mockImplementation(
		() => {
			throw new Error("no space left on device");
		},
	);
	try {
		expect(await actions["local reboot"]()).toBe(true);
	} finally {
		write.mockRestore();
	}
});

for (const [stream, applyStream] of Object.entries(streams)) {
	for (const [update, { interruptible, apply }] of Object.entries(updates)) {
		for (const [action, run] of Object.entries(actions)) {
			test(`matrix: ${action} with stream ${stream} and update ${update}`, async () => {
				// Given real stream evidence and real update authority.
				applyStream();
				apply();
				// When the production entrypoint runs.
				const ran = await run();
				// Then it runs only on confirmed idle with nothing interruptible.
				expect(ran).toBe(stream === "idle" && !interruptible);
			});
		}
	}
}
