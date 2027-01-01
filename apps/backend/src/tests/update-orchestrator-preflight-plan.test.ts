import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { join } from "node:path";
import { call } from "@orpc/server";
import { withDeviceType } from "../modules/system/device-detection.ts";
import * as transaction from "../modules/system/software-update-process.ts";
import * as updates from "../modules/system/software-updates.ts";
import { setStreamLivenessSourceForTest } from "../modules/system/stream-liveness-source.ts";
import { UpdateQuarantine } from "../modules/system/update-orchestrator/quarantine.ts";
import {
	admitAndPrepareStreamStart,
	defaultOrchestratorRuntimeDeps,
	getOrchestratorState,
	installUpdatesNow,
	runOrchestratorTick,
} from "../modules/system/update-orchestrator/runtime.ts";
import {
	getPersistentNotifications,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import { buildInitialStatus } from "../rpc/procedures/status.procedure.ts";
import {
	checkForUpdatesProcedure,
	installUpdatesNowProcedure,
	startUpdateProcedure,
} from "../rpc/procedures/system.procedure.ts";
import { aptEntryHarness } from "./helpers/apt-transport-entry-harness.ts";
import { sample } from "./helpers/apt-transport-fixture.ts";
import { useSessionOwnerForFile } from "./helpers/bind-session-owner.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import {
	cleanScopedFixture,
	movePhase,
	scopedFixture,
} from "./helpers/package-scoped-install.ts";
import { updateHarness } from "./software-updates-preflight-harness.ts";

useSessionOwnerForFile();
const { t, pinned } = aptEntryHarness();
const packages = { scope: "packages" } as const;
const nextPlan = [
	{ name: "libc6", version: "3" },
	{ name: "zlib1g", version: "3" },
];

afterEach(() => {
	setStreamLivenessSourceForTest(null);
	cleanScopedFixture();
	for (const notice of getPersistentNotifications(true).show)
		if (notice.name.startsWith("update:")) notificationRemove(notice.name);
});

async function capable(packagesAuto: boolean, failPersistence = false) {
	await pinned([sample("eth0", "ethernet", 4)]);
	const stream = { live: false };
	const pins: string[] = [];
	const quarantine = new UpdateQuarantine(
		join(t.dir, "quarantine.json"),
		async (text) => {
			pins.push(text);
		},
	);
	scopedFixture({
		quarantine,
		isStreamLive: () => stream.live,
		getPackageInstallWireState: updates.getUpdateState,
		startPackageInstall: defaultOrchestratorRuntimeDeps.startPackageInstall,
		stopPackageInstallUnit: async () => {},
		persist: (state) => {
			if (failPersistence && state.phase === "available")
				throw new Error("fixture refusal write failed");
		},
		loadSettings: async () => ({
			packagesAuto,
			systemAuto: false,
			schedule: { mode: "any-idle", start: "03:00", end: "05:00" },
			channel: "stable",
			allowPackagesOverCellular: true,
			allowSystemOverCellular: false,
		}),
		isIdle: async () => true,
		restartStale: async () => true,
	});
	const completion = Promise.withResolvers<number>();
	const launches: string[][] = [];
	spyOn(transaction, "runDetachedAptAll").mockImplementation(
		(args, _, handlers) => {
			launches.push(args.slice(args.indexOf("install") + 1));
			handlers.onStdout("Unpacking libc6 (3) over (1) ...\n");
			return completion.promise;
		},
	);
	return { quarantine, pins, launches, completion, stream };
}

async function refuse(h: Awaited<ReturnType<typeof updateHarness>>) {
	h.failure = "insufficient_space";
	expect(await installUpdatesNow(packages)).toEqual({ started: true });
	await h.check();
	expect(updates.getUpdateState()).toEqual({
		kind: "update_preflight_failed",
		preflight_reason: "insufficient_space",
	});
	h.failure = undefined;
}

// The refresh inside the next install changes both the candidate and the set.
function changeCandidates(plan = nextPlan, arch = "amd64") {
	const source = `https://deb.debian.org/debian trixie/main ${arch} Packages`;
	updates.setAptCommandRunnerForTest(async (argv) => {
		let stdout = "";
		if (argv[1] === "-s")
			stdout = plan
				.map(({ name }) => `Inst ${name} [1] (3 Debian:13/stable [${arch}])\n`)
				.join("");
		if (argv[1] === "policy")
			stdout = argv[2]
				? `${argv[2]}:\n  Candidate: 3\n  Version table:\n     3 500\n        500 ${source}\n`
				: `Package files:\n 500 ${source}\n     release o=Debian,n=trixie,l=Debian\n     origin deb.debian.org\nPinned packages:\n`;
		return { exitCode: 0, stdout, stderr: "" };
	});
}

const qualified = [
	{ name: "libc6:armhf", version: "3" },
	{ name: "zlib1g", version: "3" },
];
const unsupported = {
	kind: "failed",
	reason: "unsupported_package_architecture",
} as const;

test.each([
	["libc6:armhf", "unsupported_package_architecture"],
	["lib~test", "unsupported_package_plan"],
] as const)("deferred %s refusal survives reconnect", async (name, reason) => {
	await withDeviceType("real", async () => {
		const { launches } = await capable(false);
		await using h = await updateHarness();
		changeCandidates([{ name, version: "3" }], "armhf");
		jest.useFakeTimers();
		try {
			const discovery = updates.runUpdateDiscoveryAndReport();
			expect(updates.startSoftwareUpdate()).toEqual({ started: true });
			expect(await discovery).toBeNull();
			expect(updates.getUpdateState()).toMatchObject({
				kind: "available",
				identity: { packages: [name] },
			});
			jest.advanceTimersByTime(3000);
		} finally {
			jest.useRealTimers();
		}
		const terminal = {
			updating: null,
			update_state: { kind: "failed", reason },
		} as const;
		expect(h.frames.at(-1)).toEqual(terminal);
		expect(buildInitialStatus().status).toMatchObject(terminal);
		expect(h.commands).toEqual([]);
		expect(launches).toEqual([]);
	});
});

test.each(["stream abort", "commit", "runtime busy", "stream live"])(
	"deferred tracked start does no package work after %s",
	async (stop) => {
		await withDeviceType("real", async () => {
			const { launches, stream } = await capable(false);
			await using h = await updateHarness();
			const release = Promise.withResolvers<null>();
			updates.setSoftwareUpdateSizeRunner(() => release.promise);
			const refreshes: Array<() => unknown> = [];
			updates.setSoftwareUpdateCheckRunner((cb) => {
				refreshes.push(() => cb(null, 0));
				return true;
			});
			jest.useFakeTimers();
			try {
				const discovery = updates.runUpdateDiscoveryAndReport();
				const start = await installUpdatesNow(packages);
				release.resolve(null);
				await discovery;
				expect(start).toEqual({ started: true });
				expect(updates.isUpdating()).toBe(false);
				expect(getOrchestratorState().phase).toBe("downloading");
				if (stop === "stream abort")
					expect(await admitAndPrepareStreamStart()).toEqual({ allowed: true });
				else if (stop === "commit") movePhase("committing");
				else if (stop === "runtime busy") stream.live = true;
				else setStreamLivenessSourceForTest(() => "streaming");
				t.commands.length = 0;
				jest.advanceTimersByTime(3000);
			} finally {
				jest.useRealTimers();
				updates.resetSoftwareUpdateSizeRunner();
			}
			for (const refresh of refreshes) await refresh();
			expect({
				refreshes: refreshes.length,
				commands: t.commands,
				space: h.commands,
				launches,
			}).toEqual({ refreshes: 0, commands: [], space: [], launches: [] });
			expect(getOrchestratorState().phase).toBe(
				stop === "commit" ? "committing" : "available",
			);
			expect(updates.isUpdating()).toBe(false);
			expect(await h.marker()).toBe(h.markerBefore);
		});
	},
);

test.each([
	["initial", "scoped"],
	["initial", "unscoped"],
	["initial", "scheduled"],
	["initial", "legacy"],
	["retry", "scoped"],
	["retry", "unscoped"],
	["retry", "scheduled"],
	["retry", "legacy"],
] as const)("%s %s refuses the entire qualified plan", async (stage, route) => {
	await withDeviceType("real", async () => {
		const { quarantine, pins, launches } = await capable(route === "scheduled");
		if (stage === "initial") changeCandidates(qualified, "armhf");
		await using h = await updateHarness();
		if (stage === "retry") {
			await refuse(h);
			changeCandidates(qualified, "armhf");
		} else {
			expect(updates.getUpdateState()).toMatchObject({
				kind: "available",
				actionable_count: 2,
			});
		}
		const before = h.commands.length;
		if (route === "scheduled") {
			await runOrchestratorTick();
			await runOrchestratorTick();
		} else if (route === "legacy") {
			const reply = await call(startUpdateProcedure, undefined, {
				context: makeRpcContext(),
			});
			expect(reply).toEqual(
				stage === "initial"
					? { success: false, error: "check_unavailable" }
					: { success: true },
			);
		} else {
			const input = route === "scoped" ? packages : undefined;
			expect(await installUpdatesNow(input)).toEqual(
				stage === "initial"
					? { started: false, reason: "not_available" }
					: { started: true },
			);
		}
		if (stage === "retry") await h.check();
		expect(updates.getUpdateState()).toEqual(unsupported);
		expect(h.frames.at(-1)).toMatchObject({
			updating: null,
			update_state: unsupported,
		});
		expect(updates.isUpdating()).toBe(false);
		expect(getOrchestratorState().phase).toBe("available");
		expect(h.commands).toHaveLength(before);
		expect(launches).toEqual([]);
		expect(h.launches).toEqual([]);
		expect(await h.marker()).toBe(h.markerBefore);
		expect(await quarantine.readPending()).toEqual(
			stage === "initial" ? [] : [{ name: "libc6", version: "2" }],
		);
		expect((await quarantine.read()).failedCommits).toEqual([]);
		expect(pins).toEqual([]);
		expect(
			getPersistentNotifications(true).show.filter((n) =>
				n.name.startsWith("update:installed:"),
			),
		).toEqual([]);
	});
});

test("legacy start still launches a supported capable plan exactly once", async () => {
	await withDeviceType("real", async () => {
		const { quarantine, launches, completion } = await capable(false);
		await using h = await updateHarness();
		expect(
			await call(startUpdateProcedure, undefined, {
				context: makeRpcContext(),
			}),
		).toEqual({ success: true });
		completion.resolve(100);
		await h.check();
		expect(launches).toEqual([["libc6=2"]]);
		expect(await quarantine.readPending()).toEqual([]);
	});
});

test("pending plans and pins reject malformed names and architecture selectors", async () => {
	const { quarantine, pins } = await capable(false);
	for (const name of [
		"libc6:armhf",
		":armhf",
		"-libc6:armhf",
		"libc6:",
		"libc6::armhf",
		"libc6:armhf:arm64",
		"libc6:armHF",
		"libc6:arm.hf",
		"libc6:arm-",
		"libc6:arm--hf",
		"libc6:armhf\nPackage: other",
		"libc*:armhf",
		"libc6:*",
		"libc6:any",
		"libc6:linux-any",
		"libc6:any-arm",
		"libc6:native",
	]) {
		const plan = [{ name, version: "3" }];
		await expect(quarantine.savePending(plan)).rejects.toThrow();
		await expect(quarantine.recordPackageFailure(plan)).rejects.toThrow();
	}
	expect(await quarantine.readPending()).toEqual([]);
	expect(pins).toEqual([]);
});

test.each(["direct", "automatic"])(
	"%s retry uses the admitted pins for the commit outcome",
	async (route) => {
		await withDeviceType("real", async () => {
			const { quarantine, pins, launches, completion } = await capable(
				route === "automatic",
			);
			await using h = await updateHarness();
			await refuse(h);
			expect(await quarantine.readPending()).toEqual([
				{ name: "libc6", version: "2" },
			]);
			changeCandidates();
			if (route === "automatic") {
				await runOrchestratorTick();
				await runOrchestratorTick();
			} else expect(await installUpdatesNow()).toEqual({ started: true });
			// The first terminal already settled. Drain just the retry continuation.
			await h.check();
			expect(launches).toEqual([["libc6=3", "zlib1g=3"]]);
			const pending = await quarantine.readPending();
			await runOrchestratorTick();
			expect(getOrchestratorState().phase).toBe("committing");
			h.next();
			completion.resolve(route === "direct" ? 100 : 0);
			await h.settled();
			if (route === "automatic") await h.restarted();
			await runOrchestratorTick();
			if (route === "direct") {
				expect((await quarantine.read()).packages).toEqual(nextPlan);
				expect(pins).toEqual([
					"Package: libc6\nPin: version 3\nPin-Priority: -1\n\nPackage: zlib1g\nPin: version 3\nPin-Priority: -1\n\n",
				]);
			} else {
				const installed = getPersistentNotifications(true).show.find((n) =>
					n.name.startsWith("update:installed:"),
				);
				expect(installed?.params?.packages).toBe("libc6, zlib1g");
			}
			expect(pending).toEqual(nextPlan);
			expect(await quarantine.readPending()).toEqual([]);
		});
	},
);

test.each(["write failure", "lost ownership", "live stream"])(
	"%s prevents retry launch",
	async (fault) => {
		await withDeviceType("real", async () => {
			const { quarantine, launches } = await capable(false);
			await using h = await updateHarness();
			await refuse(h);
			changeCandidates();
			const save = quarantine.savePending.bind(quarantine);
			quarantine.savePending = async (...args) => {
				if (fault === "write failure") throw new Error("disk full");
				if (fault === "lost ownership") movePhase("available");
				else setStreamLivenessSourceForTest(() => "streaming");
				await save(...args);
			};
			expect(await installUpdatesNow(packages)).toEqual({ started: true });
			await h.check();
			expect(launches).toEqual([]);
			if (fault === "write failure")
				expect(updates.getUpdateState()).toEqual({
					kind: "failed",
					reason: "package_plan_save_failed",
				});
			expect(updates.isUpdating()).toBe(false);
			expect(getOrchestratorState().phase).toBe("available");
			expect(await h.marker()).toBe(h.markerBefore);
			expect(await quarantine.readPending()).toEqual([
				{ name: "libc6", version: "2" },
			]);
		});
	},
);

test("a stream starting after plan save stops launch and releases the offer", async () => {
	await withDeviceType("real", async () => {
		const { launches } = await capable(false);
		await using h = await updateHarness();
		await refuse(h);
		t.download = async () => {
			setStreamLivenessSourceForTest(() => "streaming");
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		expect(await installUpdatesNow(packages)).toEqual({ started: true });
		await h.check();
		expect(launches).toEqual([]);
		expect(updates.isUpdating()).toBe(false);
		expect(getOrchestratorState().phase).toBe("available");
	});
});

test("a failed refusal write publishes the offer before Check and scoped Install", async () => {
	await withDeviceType("real", async () => {
		const { launches, completion } = await capable(false, true);
		await using h = await updateHarness();
		await refuse(h);
		const phases = () =>
			h.frames.flatMap((frame) =>
				frame.update_orchestrator ? [frame.update_orchestrator.phase] : [],
			);
		expect(h.frames.at(-1)).toMatchObject({
			updating: null,
			update_state: {
				kind: "update_preflight_failed",
				preflight_reason: "insufficient_space",
			},
		});
		const context = makeRpcContext();
		expect(
			await call(checkForUpdatesProcedure, undefined, { context }),
		).toEqual({
			success: true,
		});
		await h.check();
		expect(phases()).toEqual(["awaiting-idle", "downloading", "available"]);
		expect(
			await call(installUpdatesNowProcedure, packages, { context }),
		).toEqual({
			success: true,
		});
		expect(phases().at(-1)).toBe("downloading");
		await h.check();
		expect(launches).toEqual([["libc6=2"]]);
		h.next();
		completion.resolve(100);
		await h.settled();
	});
});
