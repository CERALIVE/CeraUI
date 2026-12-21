import { expect, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import {
	isStreamReconciliationCompleted,
	setStreamReconciliationCompletedForTest,
} from "../modules/system/stream-reconciliation-latch.ts";

// Composition runs at module evaluation. A cached owner would hide the cold
// latch behind the normal test preload, regardless of marker state.
const kind = process.env.RESTART_PROJECTION_CASE;
if (!kind) {
	// The backend preload removes relative markers on exit, even on failure.
	const cmd = [
		process.execPath,
		"test",
		"--preload",
		join(import.meta.dir, "test-preload.ts"),
		import.meta.path,
	];
	for (const scenario of ["retained", "denied", "empty", "warm"]) {
		test(`first real status with ${scenario} boot evidence`, async () => {
			const dir = mkdtempSync(join(realpathSync(tmpdir()), "projection-"));
			try {
				const child = Bun.spawn(cmd, {
					cwd: dir,
					env: {
						HOME: dir,
						TMPDIR: dir,
						NODE_COMPILE_CACHE: join(dir, "node-cache"),
						BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(dir, "bun-cache"),
						RESTART_PROJECTION_CASE: scenario,
						CERALIVE_STREAMING_MARKER: join(dir, "streaming"),
						CERALIVE_EVENTS_DIR: join(dir, "events"),
					},
					stdout: "pipe",
					stderr: "pipe",
				});
				const [rc, out, err] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				expect(rc, out + err).toBe(0);
				expect(out + err).toContain(`(pass) cold singleton: ${scenario}`);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 15000);
	}
} else
	test(`cold singleton: ${kind}`, async () => {
		expect(process.env.TMPDIR).toBe(process.cwd());
		const marker = process.env.CERALIVE_STREAMING_MARKER;
		if (!marker?.startsWith(`${process.env.TMPDIR}/`))
			throw new Error("not a private marker");
		if (kind === "retained" || kind === "warm") writeFileSync(marker, "");
		const preloaded = isStreamReconciliationCompleted();
		expect(preloaded).toBe(true);
		if (kind !== "warm") setStreamReconciliationCompletedForTest(false);
		const owner = await import(
			"../modules/streaming/stream-session-orchestrator.ts"
		);
		const latch = isStreamReconciliationCompleted();
		const { LaunchProof } = await import(
			"../modules/streaming/stream-launch-proof.ts"
		);
		const { bindLaunchProof } = await import(
			"../modules/streaming/stream-launch-guard.ts"
		);
		const boot = crypto.randomUUID();
		const proof = new LaunchProof({
			boot: () => boot,
			namespace: () => "pid:[1]/time:[2]",
			process: () => undefined,
		});
		using _guard = { [Symbol.dispose]: bindLaunchProof(proof) };
		const ssh = await import("../modules/system/ssh.ts");
		using _ssh = spyOn(ssh, "getSshStatus").mockImplementation(async () =>
			ssh.getCachedSshStatus(),
		);
		const { buildInitialStatus, getStatusProcedure } = await import(
			"../rpc/procedures/status.procedure.ts"
		);
		const { statusClient } = await import("./helpers/status-client.ts");
		const { createContext, removeClient } = await import("../rpc/context.ts");
		const { createWebSocketHandler } = await import("../rpc/adapter.ts");
		const inventory = await import("../modules/modems/modem-status.ts");
		const { beginAutomaticStartWait, noteOperatorStopIntent } = await import(
			"../modules/streaming/operator-stop-intent.ts"
		);
		const { isStreamConfirmedIdle } = await import(
			"../modules/system/stream-liveness-source.ts"
		);
		const wait = beginAutomaticStartWait();
		const snapshot = async () => {
			const output: string[] = [];
			const ws = statusClient((frame) => output.push(frame));
			const initial = buildInitialStatus().status;
			const rpc = await call(getStatusProcedure, undefined, {
				context: createContext(ws),
			});
			using _inventory = spyOn(
				inventory,
				"buildModemsWireMessage",
			).mockImplementation(() => {
				throw new Error("synthetic inventory stop");
			});
			try {
				expect(() => createWebSocketHandler().open?.(ws)).toThrow(
					"synthetic inventory stop",
				);
			} finally {
				removeClient(ws);
			}
			const first = output
				.map((s) => JSON.parse(s).status)
				.find((s) => s?.stream_lifecycle !== undefined);
			return {
				physical: owner.streamLiveness(),
				confirmed: isStreamConfirmedIdle(),
				state: owner.getStreamSessionSnapshot().state,
				marked: existsSync(marker),
				held: proof.held,
				wire: [
					first.stream_lifecycle,
					initial.stream_lifecycle,
					rpc.stream_lifecycle,
				],
				pending: [
					first.automatic_start_pending,
					initial.automatic_start_pending,
					rpc.automatic_start_pending,
				],
			};
		};
		try {
			const before = await snapshot();
			if (kind !== "empty")
				expect(before.wire).toEqual([
					"reconciling",
					"reconciling",
					"reconciling",
				]);
			const { inspectBootLaunch } = await import(
				"../modules/streaming/stream-lifecycle-status.ts"
			);
			const push = await import("../modules/ui/websocket-server.ts");
			using patch = spyOn(push, "broadcastMsg");
			inspectBootLaunch(() => kind !== "denied");
			expect(patch.mock.calls).toEqual(
				kind === "empty" ? [["status", { stream_lifecycle: "idle" }]] : [],
			);
			const after = await snapshot();
			noteOperatorStopIntent();
			const cancelled = buildInitialStatus().status.automatic_start_pending;
			expect(latch).toBe(kind === "warm");
			expect(before.pending).toEqual([true, true, true]);
			expect(after.pending).toEqual([true, true, true]);
			expect(cancelled).toBe(false);
			expect(before.confirmed).toBe(false);
			expect(before.physical).toBe("unknown");
			expect(after.held).toBe(kind !== "empty");
			expect(after.physical).toBe(kind === "empty" ? "idle" : "unknown");
			const expected = kind === "empty" ? "idle" : "reconciling";
			expect(after.wire).toEqual([expected, expected, expected]);
			expect(before.held).toBe(true);
			expect(after.marked).toBe(kind !== "empty");
		} finally {
			wait();
			setStreamReconciliationCompletedForTest(preloaded);
		}
	});
