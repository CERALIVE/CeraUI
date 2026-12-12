import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnWithTimeout } from "../helpers/spawn-policy.ts";
import {
	inspectKernelRecovery,
	kernelRecoveryGuardArgv,
	kernelRecoveryUnit,
	kernelStageUnit,
	launchKernelRecovery,
	parseKernelRecoveryObservation,
	parseKernelStageObservation,
} from "../modules/system/update-orchestrator/kernel-stage-job.ts";
import { kernelRecord, kernelState } from "./helpers/kernel-update-fixture.ts";

const attempt = {
	id: kernelState.attempt,
	...kernelRecord,
	deb: "/var/tmp/kernel/kernel.deb",
};
const unit = kernelRecoveryUnit(attempt);
function status(exit = 0, active = "active"): string {
	return `LoadState=loaded\nId=${unit}\nFragmentPath=/run/systemd/transient/${unit}\nDescription=CeraLive kernel stage recovery\nTransient=yes\nType=exec\nRemainAfterExit=yes\nCollectMode=inactive-or-failed\nUser=\nDropInPaths=\nRestart=no\nActiveState=${active}\nMainPID=0\nControlPID=0\nExecMainCode=1\nExecMainStatus=${exit}\nExecStart={ path=/usr/bin/flock ; argv[]=${kernelRecoveryGuardArgv().join(" ")} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=100 ; code=exited ; status=${exit} }\n`;
}

test("recovery is one collected transient unit per attempt running only the guarded recoverer", async () => {
	// Given an attempt whose stage unit ended without settling its record.
	const seen: string[][] = [];
	// When the real launcher submits recovery.
	await launchKernelRecovery(attempt, async (argv) => {
		seen.push(argv);
		return { exitCode: 0, stdout: "", stderr: "" };
	});
	// Then PID 1 holds the shared update flock around the producer's own --recover.
	expect(seen).toEqual([
		[
			"systemd-run",
			`--unit=ceralive-kernel-recover-${kernelState.attempt}.service`,
			"--description=CeraLive kernel stage recovery",
			"--service-type=exec",
			"--collect",
			"--property=RemainAfterExit=yes",
			"--property=StandardOutput=null",
			"--property=StandardError=journal",
			"--property=RuntimeMaxSec=1800",
			"/usr/bin/flock",
			"-n",
			"-E",
			"75",
			"-x",
			"/run/lock/ceralive-update.lock",
			"/usr/lib/ceralive/ceralive-kernel-stage",
			"--recover",
		],
	]);
	expect(unit).not.toBe(kernelStageUnit(attempt));
	expect(
		kernelRecoveryUnit({
			...attempt,
			id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		}),
	).not.toBe(unit);
});

test("a refused recovery submission is a typed failure, never an outcome", async () => {
	await expect(
		launchKernelRecovery(attempt, async () => ({
			exitCode: 1,
			stdout: "",
			stderr: "Unit already exists",
		})),
	).rejects.toThrow("kernel_recovery_launch_failed");
});

test.each([
	[status(0), { kind: "terminal", exitCode: 0 }],
	[status(75, "failed"), { kind: "terminal", exitCode: 75 }],
	[status().replace("MainPID=0", "MainPID=100"), { kind: "running" }],
	[
		status().replace("ActiveState=active", "ActiveState=activating"),
		{ kind: "running" },
	],
	[
		"LoadState=not-found\nActiveState=inactive\nMainPID=0\nControlPID=0\n",
		{ kind: "absent" },
	],
] as const)(
	"recovery lifecycle parses exact owned evidence %#",
	(output, expected) => {
		expect(parseKernelRecoveryObservation(output, attempt)).toEqual(expected);
	},
);

test.each([
	(text: string) => text.replace("-n -E 75 -x", "-x"),
	(text: string) =>
		text.replace("/run/lock/ceralive-update.lock", "/run/lock/foreign"),
	(text: string) => text.replace("--recover", "--recover --attempt x"),
	(text: string) => text.replace("Transient=yes", "Transient=no"),
	(text: string) =>
		text.replace("CollectMode=inactive-or-failed", "CollectMode=inactive"),
	(text: string) => text.replace("DropInPaths=", "DropInPaths=/foreign.conf"),
	(text: string) => text.replace("User=", "User=nobody"),
	(text: string) => text.replace("kernel stage recovery", "kernel stage"),
	(text: string) => `${text}MainPID=999\n`,
	(text: string) => text.replace("ActiveState=active", "ActiveState=unknown"),
	(text: string) =>
		text
			.replace("LoadState=loaded", "LoadState=not-found")
			.replace("MainPID=0", "MainPID=100"),
])(
	"startup never adopts foreign or malformed recovery ownership %#",
	(mutate) => {
		expect(() =>
			parseKernelRecoveryObservation(mutate(status()), attempt),
		).toThrow("kernel_stage_ownership_unknown");
	},
);

test("stage and recovery units can never be mistaken for each other", () => {
	// Given the recovery unit's exact evidence, when read as the stage unit.
	expect(() => parseKernelStageObservation(status(), attempt)).toThrow(
		"kernel_stage_ownership_unknown",
	);
	// And a recovery unit of another attempt is foreign to this attempt.
	expect(() =>
		parseKernelRecoveryObservation(status(), {
			...attempt,
			id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		}),
	).toThrow("kernel_stage_ownership_unknown");
});

test("inspection reads only this attempt's recovery unit and refuses an unreadable answer", async () => {
	const seen: string[][] = [];
	expect(
		await inspectKernelRecovery(attempt, async (argv) => {
			seen.push(argv);
			return { exitCode: 0, stdout: status(0), stderr: "" };
		}),
	).toEqual({ kind: "terminal", exitCode: 0 });
	expect(seen).toEqual([
		[
			"systemctl",
			"show",
			unit,
			"--property=LoadState,Id,FragmentPath,Description,Transient,Type,RemainAfterExit,User,DropInPaths,ExecStart,ExecStartPre,ExecStartPost,ExecStop,ExecStopPost,Restart,ActiveState,MainPID,ControlPID,ExecMainCode,ExecMainStatus,CollectMode",
		],
	]);
	await expect(
		inspectKernelRecovery(attempt, async () => ({
			exitCode: 1,
			stdout: status(0),
			stderr: "",
		})),
	).rejects.toThrow("kernel_stage_ownership_unknown");
});

test("a real held update flock makes the recovery guard exit 75 without running the recoverer", async () => {
	const directory = await mkdtemp(join(tmpdir(), "kernel-recovery-lock-"));
	const lock = join(directory, "update.lock");
	const marker = join(directory, "recoverer-ran");
	const guard = kernelRecoveryGuardArgv();
	const at = guard.indexOf("/run/lock/ceralive-update.lock");
	// The recoverer is replaced by a marker write so a run is observable.
	const probe = [
		...guard.slice(0, at),
		lock,
		"/bin/sh",
		"-c",
		`: > '${marker}'`,
	];
	const holder = Bun.spawn(
		[
			"/usr/bin/flock",
			"-x",
			lock,
			"/bin/sh",
			"-ec",
			"printf 'ready\\n'; read release",
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	// Exercise the handshake even when every readiness byte arrives separately.
	const reader = holder.stdout
		.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					for (let at = 0; at < chunk.length; at++)
						controller.enqueue(chunk.subarray(at, at + 1));
				},
			}),
		)
		.getReader();
	try {
		// Subscribe before probing: the holder prints only after taking the real lock.
		const decoder = new TextDecoder();
		let readiness = "";
		while (!readiness.includes("\n")) {
			const chunk = await reader.read();
			if (chunk.done) break;
			readiness += decoder.decode(chunk.value, { stream: true });
		}
		expect(readiness + decoder.decode()).toBe("ready\n");
		expect((await spawnWithTimeout(probe, { timeoutMs: 2_000 })).exitCode).toBe(
			75,
		);
		expect(existsSync(marker)).toBe(false);
		holder.stdin.write("release\n");
		await holder.stdin.end();
		expect(await holder.exited).toBe(0);
		expect((await spawnWithTimeout(probe, { timeoutMs: 2_000 })).exitCode).toBe(
			0,
		);
		expect(existsSync(marker)).toBe(true);
	} finally {
		reader.releaseLock();
		holder.kill();
		await holder.exited;
		await rm(directory, { recursive: true, force: true });
	}
});
