import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	tryAcquireLifecycle,
	tryAcquireModemJournalKey,
	tryAcquireModemMutation,
} from "../modules/streaming/lifecycle-admission.ts";
import {
	clearOtaStreamingMarker,
	initialOtaStreamLiveness,
	setOtaStreamingMarker,
} from "../modules/streaming/ota-streaming-marker.ts";
import { bindLaunchProof } from "../modules/streaming/stream-launch-guard.ts";
import { beginSenderLaunch } from "../modules/streaming/stream-launch-ownership.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { gracefulShutdown } from "../modules/streaming/streamloop/process-runner.ts";
import { getDisruptiveActionDecision } from "../modules/system/disruptive-action-runtime.ts";
import { startSoftwareUpdate } from "../modules/system/software-updates.ts";
import { isStreamConfirmedIdle } from "../modules/system/stream-liveness-source.ts";
import {
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";

let dir: string;
let marker: string;
let path: string;
let previous: string | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "launch-"));
	marker = join(dir, "private", "streaming");
	path = `${marker}.launch.json`;
	previous = process.env.CERALIVE_STREAMING_MARKER;
	process.env.CERALIVE_STREAMING_MARKER = marker;
});
afterEach(() => {
	if (previous === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
	else process.env.CERALIVE_STREAMING_MARKER = previous;
	rmSync(dir, { recursive: true, force: true });
});

for (const fault of ["false", "throw"] as const) {
	test(`OTA establishment ${fault} prevents even the first launch`, async () => {
		let launches = 0;
		const session = createStreamSessionOrchestrator({
			createAttemptId: () => "marker-fault",
			setStreamingStatus: () => {},
			stopRuntime: async () => {},
			queryRuntime: async () => "idle",
			markStreamingForOta: () => {
				if (fault === "throw") throw new Error("marker EIO");
				return false;
			},
		});
		const answer = await session.start({
			origin: "ui",
			launch: async () => {
				launches++;
			},
		});
		expect(launches).toBe(0);
		expect(answer).toMatchObject({
			result: "failed",
			failure: { class: "engine_internal", retriable: false },
		});
		expect(session.streamLiveness()).toBe("unknown");
	});
}

const boot = crypto.randomUUID();
const identity = { pid: 71, birth: "456", parent: process.pid };
function view() {
	return {
		boot: () => boot,
		namespace: () => "pid:[123]/time:[456]",
		process: (): typeof identity | undefined => identity,
	};
}
function owner(
	proof: LaunchProof,
	queryRuntime = async () => "idle" as const,
	unmarkStreamingForOta = clearOtaStreamingMarker,
) {
	return createStreamSessionOrchestrator({
		createAttemptId: () => "launch",
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime,
		launchProof: () => proof,
		initialLiveness: initialOtaStreamLiveness,
		markStreamingForOta: setOtaStreamingMarker,
		unmarkStreamingForOta,
	});
}
function protectedLaunch() {
	const io = view();
	const proof = new LaunchProof(io);
	proof.restore(() => true);
	const session = owner(proof);
	const exit = Promise.withResolvers<number>();
	const start = () =>
		session.start({
			origin: "ui",
			launch: async () => {
				const launch = beginSenderLaunch();
				if (!launch) throw new Error("sender guard not wired");
				launch.observe({ pid: identity.pid, exited: exit.promise });
			},
		});
	return { proof, io, session, exit, start };
}

test("exact exit and a new vacancy are both required after lease release", async () => {
	const h = protectedLaunch();
	expect((await h.start()).result).toBe("started");
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(JSON.parse(readFileSync(path, "utf8")).state).toBe("committed");
	h.io.process = () => undefined;
	await h.session.reconcile();
	expect(h.session.streamLiveness()).toBe("unknown");
	expect((await h.start()).result).toBe("busy");
	expect(existsSync(marker)).toBe(true);
	h.exit.resolve(0);
	await h.exit.promise;
	expect(h.session.streamLiveness()).toBe("unknown");
	expect(await h.session.reconcile()).toBe("idle");
	expect(existsSync(path)).toBe(false);
	expect(existsSync(marker)).toBe(false);
});

test("crash before identity survives same-boot Idle but not a verified boot replacement", async () => {
	const proof = new LaunchProof(view());
	proof.restore(() => true);
	expect(setOtaStreamingMarker()).toBe(true);
	proof.begin("before-spawn");
	for (const id of [boot, crypto.randomUUID()]) {
		const next = new LaunchProof({ ...view(), boot: () => id });
		next.restore(() => true);
		const session = owner(next);
		expect(await session.reconcile()).toBe(
			id === boot ? "reconciling" : "idle",
		);
		expect(existsSync(marker)).toBe(id === boot);
	}
});

test("restart cannot consume a pre-exit observation or unmark a successor", async () => {
	const h = protectedLaunch();
	await h.start();
	const next = new LaunchProof(h.io);
	next.restore(() => false);
	const gate = Promise.withResolvers<"idle">();
	const session = owner(next, () => gate.promise);
	const stale = session.reconcile();
	h.io.process = () => ({ ...identity, birth: "457" });
	gate.resolve("idle");
	expect(await stale).toBe("reconciling");
	expect(await session.reconcile()).toBe("idle");
	expect(setOtaStreamingMarker()).toBe(true);
	next.begin("successor");
	const saved = readFileSync(path, "utf8");
	h.exit.resolve(0);
	await h.session.reconcile();
	expect(readFileSync(path, "utf8")).toBe(saved);
	expect(existsSync(marker)).toBe(true);
});

test("denied inspection and a different process view cannot establish absence", async () => {
	const h = protectedLaunch();
	await h.start();
	for (const io of [
		{
			...view(),
			process: () => {
				throw new Error("denied");
			},
		},
		{
			...view(),
			namespace: () => "pid:[999]/time:[456]",
			process: () => undefined,
		},
		{ ...view(), process: () => ({ ...identity, birth: "" }) },
		{ ...view(), boot: () => "invalid", process: () => undefined },
	]) {
		const next = new LaunchProof(io);
		next.restore(() => true);
		expect(await owner(next).reconcile()).toBe("reconciling");
		expect(existsSync(marker)).toBe(true);
	}
	h.exit.resolve(0);
});

test("storage faults and malformed records never authorize a child", async () => {
	const proof = new LaunchProof(view());
	proof.restore(() => true);
	expect(setOtaStreamingMarker()).toBe(true);
	mkdirSync(path);
	expect(() => proof.begin("blocked")).toThrow();
	rmSync(path, { recursive: true });
	writeFileSync(path, '{"version":1,"version":2}', { mode: 0o600 });
	const next = new LaunchProof(view());
	next.restore(() => true);
	expect(await owner(next).reconcile()).toBe("reconciling");
	expect(readFileSync(path, "utf8")).toBe('{"version":1,"version":2}');
	expect(existsSync(marker)).toBe(true);
});

test("untrusted marker parent cannot redirect establishment", () => {
	symlinkSync(dir, join(dir, "private"));
	const proof = new LaunchProof(view());
	proof.restore(() => true);
	expect(proof.held).toBe(true);
	expect(existsSync(join(dir, "streaming"))).toBe(false);
});

test("failed unmark keeps the owner for a fresh retry", async () => {
	const h = protectedLaunch();
	await h.start();
	h.exit.resolve(0);
	await h.exit.promise;
	const next = new LaunchProof({ ...view(), process: () => undefined });
	next.restore(() => false);
	let unlinks = 0;
	const failed = owner(next, undefined, () => {
		unlinks++;
		return false;
	});
	expect(await failed.reconcile()).toBe("reconciling");
	expect(unlinks).toBe(1);
	expect(existsSync(marker)).toBe(true);
	rmSync(marker);
	mkdirSync(marker);
	expect(await h.session.reconcile()).toBe("reconciling");
	expect(existsSync(path)).toBe(true);
	rmSync(marker, { recursive: true });
	expect(await h.session.reconcile()).toBe("idle");
});

test("failed TERM and timer KILL do not break shutdown supervision", async () => {
	const signals: string[] = [];
	const child = Bun.spawn(["/usr/bin/sleep", "60"], {
		env: process.env,
		stdin: "inherit",
		stdout: "inherit",
		stderr: "pipe",
	});
	try {
		const proc = new Proxy(child, {
			get(target, key) {
				if (key !== "kill") return Reflect.get(target, key, target);
				return (signal: string) => {
					signals.push(signal);
					throw new Error("denied");
				};
			},
		});
		const done = gracefulShutdown(0, [
			{ proc, spawnfile: "dummy", exitListeners: [] },
		]);
		await done;
		expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
		expect(child.exitCode).toBeNull();
	} finally {
		child.kill("SIGTERM");
		await child.exited;
		expect(existsSync(`/proc/${child.pid}`)).toBe(false);
	}
});

test("closed boot guard excludes both install paths and physical mutations, not journal recovery", async () => {
	const proof = new LaunchProof(view());
	const unbind = bindLaunchProof(proof);
	try {
		expect(existsSync(join(dir, "private"))).toBe(false);
		setOrchestratorRuntimeDepsForTest({});
		setOrchestratorStateForTest({
			...initialOrchestratorState(0),
			phase: "available",
		});
		for (const phase of ["boot", "inspection denied", "after lease"] as const) {
			if (phase === "inspection denied") proof.restore(() => false);
			if (phase === "after lease") {
				proof.restore(() => true);
				expect(await owner(proof).reconcile()).toBe("idle");
				expect(isStreamConfirmedIdle()).toBe(true);
				expect(setOtaStreamingMarker()).toBe(true);
				proof.begin("uncertain");
			}
			expect(isStreamConfirmedIdle()).toBe(false);
			expect(getDisruptiveActionDecision()).toEqual({
				allowed: false,
				reason: "stream_liveness_unknown",
			});
			expect(startSoftwareUpdate()).toEqual({
				started: false,
				reason: "streaming",
			});
			expect(await installUpdatesNow({ scope: "packages" })).toEqual({
				started: false,
				reason: "stream_active",
			});
			expect(tryAcquireLifecycle("modem-transition").admitted).toBe(false);
			expect(tryAcquireModemMutation("usb:a")).toEqual({
				admitted: false,
				refusal: "streaming_active",
			});
			const journal = tryAcquireModemJournalKey("usb:a");
			try {
				expect(journal).toBeDefined();
			} finally {
				journal?.release();
			}
		}
	} finally {
		resetOrchestratorRuntimeForTest();
		unbind();
	}
});

test("a child with no verified birth holds until its actual exit", async () => {
	const h = protectedLaunch();
	h.io.process = () => ({ ...identity, parent: 1 });
	expect((await h.start()).result).toBe("failed");
	expect(h.proof.evidence?.sender).toBe("possible");
	expect(h.proof.evidence?.state).toBe("abandoned");
	expect(await h.session.reconcile()).toBe("reconciling");
	h.exit.resolve(0);
	await h.exit.promise;
	expect(await h.session.reconcile()).toBe("idle");
});

test("known preparation survives restart and needs an owner-bound release before vacancy", async () => {
	const proof = new LaunchProof(view());
	proof.restore(() => true);
	expect(proof.mark()).toBe(true);
	const launch = proof.begin("protected");
	const exit = Promise.withResolvers<number>();
	launch.observe({ pid: identity.pid, exited: exit.promise });
	const instance = crypto.randomUUID();
	const attempt = crypto.randomUUID();
	const key = { mode: "fenced", instance, handle: "9" } as const;
	launch.beforeWrite({ ...key, attempt: null, stage: "prepare" });
	expect(() =>
		launch.beforeWrite({ ...key, attempt, handle: "10", stage: "prepared" }),
	).toThrow("sender unavailable");
	launch.beforeWrite({ ...key, attempt, stage: "prepared" });
	launch.beforeWrite({ ...key, attempt, stage: "start" });
	exit.resolve(0);
	const next = new LaunchProof({ ...view(), process: () => undefined });
	next.restore(() => false);
	expect(next.evidence?.engine).toEqual({ ...key, attempt, stage: "start" });
	expect(next.evidence?.restrictSuccessor).toBe(true);
	const session = owner(next);
	next.noteReservationReleased(crypto.randomUUID());
	expect(await session.reconcile()).toBe("reconciling");
	next.noteReservationReleased(launch.physicalId);
	expect(existsSync(marker)).toBe(true);
	expect(await session.reconcile()).toBe("idle");
});
