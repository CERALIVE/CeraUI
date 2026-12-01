import { expect, test } from "bun:test";
import {
	chmod,
	link,
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOwnedOsStageGuard } from "../modules/system/update-orchestrator/os-stage-job.ts";
import {
	OS_STAGE_GUARD_UNIT,
	type OsStageJobRecord,
	prepareOsStageJob,
	readOsJobFile,
	readOsStageJob,
	writePrivateOsJobFile,
} from "../modules/system/update-orchestrator/os-stage-job-files.ts";
import { guardTest, guardUnit } from "./helpers/os-guard-harness.ts";
import { createTestOsStageGuard } from "./helpers/os-stage-test-guard.ts";

const token = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const baseline = {
	instance: "659:10",
	active: true,
	operation: "idle",
	processes: ["659:10"],
	resources: [],
	bootId: "boot-B",
	bootPrimary: "rootfs.1",
	bootedSlot: "rootfs.1",
	bootedDevice: "179:5",
	bootedHealthy: true,
	targetSlot: "rootfs.0",
	targetDevice: "179:4",
	targetInactive: true,
	activationArmed: false,
};
const record: OsStageJobRecord = {
	schema: 1,
	attemptId: token,
	candidateKey: "candidate-sha",
	bundleUrl:
		"https://images.ceralive.tv/releases/rock-5b-plus/2026.10.51/bundle.raucb",
	baseline,
	processes: baseline.processes,
	resources: [],
	launched: false,
	cliSettled: true,
	requireNewInstance: false,
};
guardTest(
	"each new pair records its current daemon before launch without releasing flock",
	record,
	async (h) => {
		await h.owner.acquire();
		h.owner.remember({ ...baseline, resources: ["mount:old"] }, true, true);
		const next = {
			...baseline,
			instance: "371279:99",
			processes: ["371279:99"],
		};
		h.owner.beginAttempt(next, "eth0/4");
		expect(await readOsStageJob(h.directory, process.getuid?.())).toMatchObject(
			{
				baseline: next,
				pair: "eth0/4",
				processes: next.processes,
				resources: [],
				launched: true,
				cliSettled: false,
			},
		);
		expect(await h.contender()).toBe(75);
		h.owner.remember(next, true, true);
		await h.owner.release(next, true);
	},
);

guardTest(
	"settlement callback runs under flock before the safe release acknowledgement",
	record,
	async (h) => {
		await h.owner.acquire();
		let invoked = false;
		await h.owner.release(baseline, true, () => {
			invoked = true;
			expect(h.owner.record().attemptId).toBe(token);
		});
		expect(invoked).toBe(true);
		expect(await h.contender()).toBe(0);
	},
);

guardTest(
	"a refused settlement callback never acknowledges release",
	record,
	async (h) => {
		await h.owner.acquire();
		await expect(
			h.owner.release(baseline, true, () => {
				throw new Error("fenced settlement");
			}),
		).rejects.toThrow("fenced settlement");
		expect(
			await readOsJobFile("release", h.directory, process.getuid?.()),
		).toBeNull();
		expect(await h.contender()).toBe(75);
		await h.owner.release(baseline, true);
	},
);

async function publication(
	run: (job: {
		root: string;
		directory: string;
		helper: string;
	}) => Promise<void>,
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "ceraui-os-guard-publish-"));
	try {
		const directory = join(root, "job");
		await prepareOsStageJob(record, directory, process.getuid?.());
		// A pre-set release marker makes the guard exit as soon as it has published.
		writePrivateOsJobFile("release", `${token}\n`, directory);
		const helper = await createTestOsStageGuard(root, directory);
		await run({ root, directory, helper });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("the guard publishes ready by replacement, never by writing it in place", () =>
	publication(async ({ root, directory, helper }) => {
		const ready = join(directory, "ready");
		const witness = join(root, "witness");
		await Bun.write(ready, "stale\n");
		await link(ready, witness);
		const guard = Bun.spawn([helper, token], { stderr: "inherit" });
		expect(await guard.exited).toBe(0);
		expect(await Bun.file(ready).text()).toBe(`${token}\n`);
		// An in-place write would change the old inode, which a reader may hold.
		expect(await Bun.file(witness).text()).toBe("stale\n");
	}));

test("a publication stopped before its rename adds nothing to the private directory", () =>
	publication(async ({ root, directory, helper }) => {
		const bin = join(root, "bin");
		await Bun.write(join(bin, "mv"), "#!/bin/sh\nexit 1\n");
		await chmod(join(bin, "mv"), 0o700);
		const guard = Bun.spawn([helper, token], {
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
			stderr: "ignore",
		});
		expect(await guard.exited).toBe(1);
		expect((await readdir(directory)).sort()).toEqual([
			"job.json",
			"release",
			"token",
		]);
	}));

test("a directory in place of ready ends the guard instead of keeping the lock", () =>
	publication(async ({ directory, helper }) => {
		await mkdir(join(directory, "ready"));
		const guard = Bun.spawn([helper, token], { stderr: "ignore" });
		expect(await guard.exited).toBe(1);
		expect(await readdir(join(directory, "ready"))).toEqual([]);
	}));

function unit(active = true, status = 0): string {
	return guardUnit(token, active, status);
}
guardTest(
	"real flock excludes a second writer through CLI failure, recovery and between-attempt handoff",
	record,
	async (h) => {
		// Given a systemd fake launches only a real temp-path flock helper.
		await h.owner.acquire();
		// When attempt 1 fails, recovers and prepares attempt 2 under the same owner.
		const held = [await h.contender()];
		h.owner.remember({
			...baseline,
			operation: "installing",
			resources: ["mount:51"],
		});
		held.push(await h.contender());
		h.owner.remember(baseline, true, true);
		held.push(await h.contender());
		h.owner.remember(baseline, true, false);
		held.push(await h.contender());
		h.owner.remember(baseline, true, true);
		await h.owner.release(baseline, true);
		// Then only proved-safe settlement releases the continuous job lock.
		expect(held).toEqual([75, 75, 75, 75]);
		expect(await h.contender()).toBe(0);
	},
);

guardTest(
	"observer loss and wrong-token acknowledgement retain the independent lock owner",
	record,
	async (h) => {
		// Given an independent owner without an observer pipe.
		await h.owner.acquire();
		// When observation ceases and an incorrect token appears for over one helper poll.
		writePrivateOsJobFile("release", "different-attempt\n", h.directory);
		await h.waitForWrongToken();
		// Then ownership survives; a foreign marker is private-provenance drift, so
		// release refuses rather than overwrite it, and the lock stays held.
		expect(await h.contender()).toBe(75);
		expect(await h.owner.held()).toBe(true);
		h.owner.remember(baseline, true, true);
		await expect(h.owner.release(baseline, true)).rejects.toHaveProperty(
			"reason",
			"rauc_recovery_unproven",
		);
		expect(
			await readOsJobFile("release", h.directory, process.getuid?.()),
		).toBe("different-attempt\n");
		expect(await h.contender()).toBe(75);
		expect(
			h.commands.some(
				(argv) => argv[1] === "stop" || argv[1] === "reset-failed",
			),
		).toBe(false);
		expect(
			h.commands.some(
				(argv) => argv.includes("--pipe") || argv.includes("--scope"),
			),
		).toBe(false);
	},
);

guardTest(
	"admission authority refuses private token drift while physical guardian ownership remains held",
	record,
	async (h) => {
		// Given a live independently held guardian and its captured private directory.
		await h.owner.acquire();
		writePrivateOsJobFile("release", "different-attempt\n", h.directory);
		const assertAuthority = h.owner.assertAuthority;
		if (!assertAuthority)
			throw new Error("production owner authority assertion missing");
		// When admission reasserts persisted authority rather than just the kernel lock.
		await expect(assertAuthority()).rejects.toMatchObject({
			reason: "rauc_recovery_unproven",
			diagnostics: { refusal: "private-provenance-mismatch" },
		});
		// Then lock ownership is not falsely erased or released by the authority refusal.
		expect(await h.owner.held()).toBe(true);
		expect(await h.contender()).toBe(75);
	},
);

guardTest(
	"unproven quiescence and pin teardown never acknowledge release",
	record,
	async (h) => {
		// Given an unsettled CLI, when release is attempted.
		await h.owner.acquire();
		h.owner.remember(baseline, true, false);
		await expect(h.owner.release(baseline, true)).rejects.toHaveProperty(
			"reason",
			"rauc_recovery_unproven",
		);
		// Then no release token exists and another writer cannot enter.
		expect(
			await readOsJobFile("release", h.directory, process.getuid?.()),
		).toBeNull();
		expect(await h.contender()).toBe(75);
		h.owner.remember(baseline, true, true);
		await expect(h.owner.release(baseline, false)).rejects.toHaveProperty(
			"reason",
			"rauc_recovery_unproven",
		);
		await h.owner.release(baseline, true);
	},
);

guardTest(
	"private file reader refuses symlinked attempt acknowledgement",
	record,
	async (h) => {
		// Given a live directory, when a symlink replaces its release file.
		await h.owner.acquire();
		await symlink(join(h.directory, "token"), join(h.directory, "release"));
		// Then even a matching token through the symlink is not an acknowledgement.
		await expect(
			readOsJobFile("release", h.directory, process.getuid?.()),
		).rejects.toThrow();
		expect(await h.contender()).toBe(75);
		await rm(join(h.directory, "release"));
		await h.owner.release(baseline, true);
	},
);

test.each([
	[
		"wrong token",
		(text: string) =>
			text.split(token).join("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
	],
	[
		"foreign fragment",
		(text: string) =>
			text.replace("/run/systemd/transient/", "/etc/systemd/system/"),
	],
	[
		"drop-in",
		(text: string) =>
			text.replace("DropInPaths=", "DropInPaths=/etc/evil.conf"),
	],
	[
		"extra shell command",
		(text: string) => text.replace(`${token} ;`, `${token} /bin/sh -c true ;`),
	],
	[
		"duplicate property",
		(text: string) => `${text}\nId=${OS_STAGE_GUARD_UNIT}`,
	],
])("foreign %s is not adoptable", (_name, mutate) => {
	// Given a same-named foreign unit, when checking exact identity.
	expect(isOwnedOsStageGuard(unit(), token)).toBe(true);
	// Then no mutated unit is adopted.
	expect(isOwnedOsStageGuard(mutate(unit()), token)).toBe(false);
});
