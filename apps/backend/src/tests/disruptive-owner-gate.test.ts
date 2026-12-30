import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { completionRebootGateForTest } from "../modules/system/deferred-completion-reboot.ts";
import { notifyDisruptiveActionRefused } from "../modules/system/disruptive-action-refusal.ts";
import {
	reserveDisruptiveAction,
	setDisruptiveUpdateBusySource,
} from "../modules/system/disruptive-action-reservation.ts";
import { getDisruptiveActionDecision } from "../modules/system/disruptive-action-runtime.ts";
import { setDisruptiveRetryClockForTest } from "../modules/system/disruptive-retry.ts";
import {
	rebootAfterUpdate,
	resetRebootRunner,
	setRebootRunner,
} from "../modules/system/software-updates.ts";
import {
	getOrchestratorDisruptionBusyReasons,
	resetOrchestratorRuntimeForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { dropUpdateReboot } from "../modules/system/update-reboot-note.ts";
import * as notifications from "../modules/ui/notifications.ts";
import { scratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";

await completionRebootGateForTest;
beforeEach(() => {
	resetOrchestratorRuntimeForTest();
	updateStatus(false);
	updateStreamLifecycleState("idle");
});
afterEach(() => {
	resetOrchestratorRuntimeForTest();
	updateStatus(false);
	updateStreamLifecycleState("idle");
});

test("heldBy ignores only a still-active owner's own reservation", () => {
	// Given a held operation and unrelated owner.
	const owner = Symbol("a");
	reserveDisruptiveAction({ allowed: true }, "service", owner);
	// When the gate evaluates the two identities.
	const own = getDisruptiveActionDecision({ heldBy: owner });
	const other = getDisruptiveActionDecision({ heldBy: Symbol("b") });
	// Then only active ownership grants re-entry.
	expect(own).toEqual({ allowed: true });
	expect(other).toEqual({ allowed: false, reason: "update_in_progress" });
});

test("heldBy refuses a released owner even while no other operation is held", () => {
	// Given completed ownership whose symbol survived.
	const owner = Symbol("a");
	const admission = reserveDisruptiveAction(
		{ allowed: true },
		"service",
		owner,
	);
	if (!admission.allowed) throw new Error("reserve refused");
	admission.reservation.releaseAfterCompletion();
	// When a late descendant rechecks permission.
	const decision = getDisruptiveActionDecision({ heldBy: owner });
	// Then free device state cannot resurrect the old lifetime.
	expect(decision).toEqual({ allowed: false, reason: "update_in_progress" });
});

test("heldBy retains a final streaming refusal", () => {
	// Given active ownership and new live evidence.
	const owner = Symbol("a");
	reserveDisruptiveAction({ allowed: true }, "service", owner);
	updateStatus(true);
	// When its nested step rechecks current liveness.
	const decision = getDisruptiveActionDecision({ heldBy: owner });
	// Then ownership is not a stream-safety bypass.
	expect(decision).toEqual({ allowed: false, reason: "streaming" });
});

test("only an unregistered update busy source holds back a completion reboot", async () => {
	// Given an idle device where just the module registration is missing.
	using _directory = scratchWorkingDirectory();
	const { NODE_ENV, MOCK_MODE } = process.env;
	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	const wakeups: (() => Promise<void>)[] = [];
	setDisruptiveRetryClockForTest({
		schedule: (run) => {
			wakeups.push(run);
			return () => {};
		},
	});
	setDisruptiveUpdateBusySource();
	const calls: string[] = [];
	setRebootRunner((command) => {
		calls.push(command);
	});
	try {
		// When the completion-only port evaluates its default source, twice.
		rebootAfterUpdate();
		expect(wakeups).toHaveLength(1);
		await wakeups.shift()?.();
		// Then lack of authority is refusal, not idle permission.
		expect(calls).toEqual([]);
		expect(wakeups).toHaveLength(1);
		// And registering it is all the same request was waiting for.
		setDisruptiveUpdateBusySource(getOrchestratorDisruptionBusyReasons);
		await wakeups.shift()?.();
		expect(calls).toEqual(["reboot"]);
		expect(wakeups).toEqual([]);
	} finally {
		setDisruptiveRetryClockForTest(null);
		resetRebootRunner();
		dropUpdateReboot();
		setDisruptiveUpdateBusySource(getOrchestratorDisruptionBusyReasons);
		if (NODE_ENV === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = NODE_ENV;
		if (MOCK_MODE !== undefined) process.env.MOCK_MODE = MOCK_MODE;
	}
});

test("pending-action broadcast uses existing generic busy copy without claiming an update", () => {
	// Given a service hold, not a package transaction.
	reserveDisruptiveAction({ allowed: true }, "service");
	const broadcast = spyOn(notifications, "notificationBroadcast");
	try {
		// When the pending-action refusal reaches the local notification port.
		notifyDisruptiveActionRefused("update_in_progress");
		// Then the literal translated key describes generic device busy state.
		expect(broadcast).toHaveBeenCalledWith(
			"disruptive_action_refused",
			"warning",
			expect.any(String),
			10,
			false,
			true,
			false,
			"network.os.deviceBusy",
		);
	} finally {
		broadcast.mockRestore();
	}
});
