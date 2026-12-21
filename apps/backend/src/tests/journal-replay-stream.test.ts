import { afterEach, expect, jest, spyOn, test } from "bun:test";
import type { ModemMutationEntry } from "@ceraui/rpc/schemas";
import {
	resetBandMmcliDeps,
	setBandMmcliDeps,
} from "../modules/modems/band-mmcli.ts";
import { createFccUnlockRollbackHandler } from "../modules/modems/fcc-unlock.ts";
import * as roster from "../modules/modems/modem-wire-producer.ts";
import { removeModem, setModem } from "../modules/modems/modems-state.ts";
import {
	commitMutationEntry,
	readMutationEntry,
} from "../modules/modems/mutation-journal.ts";
import {
	overrideMutationRollbackForTest,
	setMutationCaptureDeps,
} from "../modules/modems/mutation-rollback.ts";
import { heldModemMutations } from "../modules/streaming/lifecycle-admission.ts";
import { clearOtaStreamingMarker } from "../modules/streaming/ota-streaming-marker.ts";
import {
	awaitRecoveryBarrier,
	isRecoveryPending,
} from "../modules/streaming/recovery-barrier.ts";
import { bindLaunchProof } from "../modules/streaming/stream-launch-guard.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import { bindStreamLiveness } from "../modules/streaming/stream-liveness.ts";
import { createSessionOwnership } from "../modules/streaming/stream-session-ownership.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import { isStreamConfirmedIdle } from "../modules/system/stream-liveness-source.ts";
import {
	noteStreamReconciliationCompleted,
	setStreamReconciliationCompletedForTest,
} from "../modules/system/stream-reconciliation-latch.ts";
import {
	JournalRetryClock,
	seedFailedMutation,
} from "./helpers/journal-reconciliation-harness.ts";
import {
	replayHardware,
	seedInterruptedMutation,
	useReplayHarness,
} from "./helpers/journal-replay-harness.ts";
import {
	acknowledgeMutation,
	createFiveGRollbackHandler,
	initMutationRecovery,
	restoreBandLock,
} from "./helpers/stream-replay-fixtures.ts";

useReplayHarness();
afterEach(() => {
	jest.restoreAllMocks();
	resetBandMmcliDeps();
	removeModem(42);
	setStreamReconciliationCompletedForTest(true);
});

function radio() {
	setModem(42, {
		ifname: "wwan0",
		name: "fixture",
		sim_network: "",
		network_type: { supported: {}, active: null },
	});
	spyOn(roster, "getModemIdPath").mockReturnValue("usb:b");
}

test("boot replay defers USB writes through capped waits but allows journal retirement", async () => {
	await seedInterruptedMutation();
	await seedFailedMutation();
	const proof = new LaunchProof({
		boot: () => "df7a366a-c649-4835-8658-00c62e29a978",
		namespace: () => "pid:[1]/time:[2]",
		process: () => undefined,
	});
	const unbind = bindLaunchProof(proof);
	const owner = createSessionOwnership({
		createAttemptId: () => "replay",
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		launchProof: () => proof,
	});
	const restore = bindStreamLiveness(owner.streamLiveness);
	const clock = new JournalRetryClock();
	const writes: string[] = [];
	setMutationCaptureDeps({
		enumerate: async () => [
			replayHardware("usb:a"),
			replayHardware("usb:b", "0802"),
		],
	});
	using _usb = overrideMutationRollbackForTest("usb-mode", {
		rollback: async (key) => {
			writes.push(key);
			return "restored";
		},
	});
	try {
		proof.restore(() => false);
		const stale = proof.beforeObservation();
		expect(isStreamConfirmedIdle()).toBe(false);
		const first = await initMutationRecovery({ sleep: clock.sleep });
		expect(writes).toEqual([]);
		expect(first).toMatchObject({ blocked: 1, rolledBack: 0, unreadable: 1 });
		expect(heldModemMutations()).toEqual([]);
		expect(await acknowledgeMutation("usb:a", "verified-rollback")).toEqual({
			success: true,
			state: "acknowledged",
		});
		expect(await readMutationEntry("usb:a")).toBeUndefined();
		const done = awaitRecoveryBarrier();
		for (let n = 2; n <= 8; n++) {
			clock.advance();
			await Promise.race([clock.at(n), done]);
			expect(isRecoveryPending()).toBe(true);
		}
		expect(clock.waits).toEqual([
			1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000,
		]);
		expect(writes).toEqual([]);
		expect((await readMutationEntry("usb:b"))?.state).toBe("executing");
		proof.restore(() => true);
		expect(proof.clear(stale, clearOtaStreamingMarker)).toBe(false);
		expect(isStreamConfirmedIdle()).toBe(false);
		expect(
			proof.clear(proof.beforeObservation(), clearOtaStreamingMarker),
		).toBe(true);
		expect(isStreamConfirmedIdle()).toBe(true);
		clock.advance();
		await Promise.race([done, clock.at(9)]);
		expect(writes).toEqual(["usb:b"]);
		expect(await readMutationEntry("usb:b")).toBeUndefined();
		expect(isRecoveryPending()).toBe(false);
	} finally {
		restore();
		unbind();
		clearOtaStreamingMarker();
	}
});

test("a live stream appearing during the band read defers the exact restore until idle", async () => {
	const entry: ModemMutationEntry = {
		version: 1,
		stableKey: "usb:b",
		kind: "band-lock",
		state: "executing",
		attemptId: "band",
		startedAt: 1,
		updatedAt: 1,
		preState: { bands: ["any"] },
		history: [{ state: "executing", at: 1 }],
	};
	await commitMutationEntry(entry);
	radio();
	using _band = overrideMutationRollbackForTest("band-lock", {
		rollback: restoreBandLock,
	});
	let current = "eutran-28";
	const writes: string[] = [];
	const live = spyOn(streaming, "getIsStreaming").mockReturnValue(false);
	let first = true;
	setBandMmcliDeps({
		readModem: async () => {
			if (first) live.mockReturnValue(true);
			first = false;
			return `modem.generic.current-bands.length : 1\nmodem.generic.current-bands.value[1] : ${current}`;
		},
		setBands: async (device, spec) => {
			writes.push(`${device}:${spec}`);
			current = spec;
			return "successfully set current bands in the modem";
		},
	});
	const clock = new JournalRetryClock();
	const result = await initMutationRecovery({ sleep: clock.sleep });
	expect(writes).toEqual([]);
	expect(result.unreadable).toBe(1);
	expect(await readMutationEntry("usb:b")).toEqual(entry);
	live.mockReturnValue(false);
	const done = awaitRecoveryBarrier();
	clock.advance();
	await Promise.race([done, clock.at(2)]);
	expect(writes).toEqual(["42:any"]);
	expect(current).toBe("any");
	expect(isRecoveryPending()).toBe(false);
	expect(await readMutationEntry("usb:b")).toBeUndefined();
});

test("lost reconciliation during capture defers 5G, not local FCC policy or a later real refusal", async () => {
	const base = {
		version: 1 as const,
		state: "armed" as const,
		startedAt: 1,
		updatedAt: 1,
		history: [{ state: "armed" as const, at: 1 }],
	};
	await commitMutationEntry({
		...base,
		stableKey: "usb:b",
		kind: "five-g-pref",
		attemptId: "radio",
		preState: { allowed: "4g,5g", preferred: "5g" },
	});
	await commitMutationEntry({
		...base,
		stableKey: "usb:a",
		kind: "fcc-unlock",
		attemptId: "policy",
		preState: { key: "fixture", enabled: true },
	});
	radio();
	let pending = true;
	setMutationCaptureDeps({
		enumerate: async () => {
			if (pending) setStreamReconciliationCompletedForTest(false);
			return [replayHardware("usb:a"), replayHardware("usb:b")];
		},
	});
	const writes: string[] = [];
	const saved: Record<string, boolean>[] = [];
	using _fcc = overrideMutationRollbackForTest(
		"fcc-unlock",
		createFccUnlockRollbackHandler({
			loadPolicy: async () => ({}),
			loadPolicyBaseline: async () => ({}),
			savePolicy: async (policy) => {
				saved.push(policy);
			},
			reprobe: async () => false,
			broadcast: () => {},
		}),
	);
	using _fiveG = overrideMutationRollbackForTest(
		"five-g-pref",
		createFiveGRollbackHandler({
			setNetworkTypes: async (device, allowed, preferred) => {
				writes.push(`${device}:${allowed}:${preferred}`);
				return false;
			},
			readRadioModes: async () => undefined,
			broadcast: () => {},
		}),
	);
	const clock = new JournalRetryClock();
	const first = await initMutationRecovery({ sleep: clock.sleep });
	expect(writes).toEqual([]);
	expect(saved).toEqual([{ fixture: true }]);
	expect(first).toMatchObject({ rolledBack: 1, blocked: 0, unreadable: 1 });
	expect((await readMutationEntry("usb:b"))?.state).toBe("armed");
	pending = false;
	// A completed, silent boot is sufficient on an unprotected baseline.
	noteStreamReconciliationCompleted();
	const done = awaitRecoveryBarrier();
	clock.advance();
	await Promise.race([done, clock.at(2)]);
	expect(writes).toEqual(["42:4g,5g:5g"]);
	expect((await readMutationEntry("usb:b"))?.state).toBe("failed");
	expect(isRecoveryPending()).toBe(false);
});
