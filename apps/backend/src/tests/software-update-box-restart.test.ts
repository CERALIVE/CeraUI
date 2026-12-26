/*
 * What a package install started from the page restarts once it has ended, by
 * two examples: a package of a Jetson's own system (`nvidia-l4t-…`) restarts
 * the whole box, curl only the service. Debian 13 calls curl's library
 * `libcurl4t64`, whose name has the same letters in it.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { updateStreamLifecycleState } from "../modules/streaming/stream-lifecycle-status.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { setSavedUpdateStateRead } from "../modules/system/package-install-hold.ts";
import { resetBootReadiness } from "../modules/system/readiness.ts";
import * as transaction from "../modules/system/software-update-process.ts";
import {
	resetRebootRunner,
	setRebootRunner,
	startSoftwareUpdate,
} from "../modules/system/software-updates.ts";
import { resetOrchestratorRuntimeForTest } from "../modules/system/update-orchestrator/runtime.ts";
import { updateHarness } from "./software-updates-preflight-harness.ts";

let boxRestarts = 0;
let decided = Promise.withResolvers<void>();

function reset(): void {
	resetOrchestratorRuntimeForTest();
	// Startup has read the saved state; the runtime reset above closed the latch.
	setSavedUpdateStateRead(true);
	resetBootReadiness();
	updateStatus(false);
	updateStreamLifecycleState("idle");
}

beforeEach(() => {
	reset();
	boxRestarts = 0;
	decided = Promise.withResolvers<void>();
	setRebootRunner(() => {
		boxRestarts++;
		decided.resolve();
	});
});

afterEach(() => {
	resetRebootRunner();
	reset();
});

async function install(aptOutput: string) {
	await using h = await updateHarness();
	spyOn(transaction, "runDetachedAptUpgrade").mockImplementation(
		(_args, handlers) => {
			handlers.onStdout(aptOutput);
			return Promise.resolve(0);
		},
	);
	expect(startSoftwareUpdate()).toEqual({ started: true });
	await h.check();
	await Promise.race([decided.promise, h.restarted()]);
	return { box: boxRestarts, service: h.restarts };
}

test("a curl security update does not restart the box", async () => {
	const recorded = await Bun.file(
		new URL("./fixtures/apt-opi-upgrade-20261014.stdout", import.meta.url),
	).text();
	expect(recorded).toContain("curl libcurl3t64-gnutls libcurl4t64");

	expect(await install(recorded)).toEqual({ box: 0, service: 1 });
});

test("a Jetson system package still restarts the box", async () => {
	expect(
		await install(
			"The following packages will be upgraded:\n  curl nvidia-l4t-core\n2 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n",
		),
	).toEqual({ box: 1, service: 0 });
});
