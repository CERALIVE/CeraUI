import { afterEach, expect, spyOn, test } from "bun:test";
import * as transaction from "../modules/system/software-update-process.ts";
import {
	setSoftwareUpdateCheckRunner,
	startSoftwareUpdate,
} from "../modules/system/software-updates.ts";
import { resetOrchestratorRuntimeForTest } from "../modules/system/update-orchestrator/runtime.ts";
import { aptEntryHarness } from "./helpers/apt-transport-entry-harness.ts";
import { sample } from "./helpers/apt-transport-fixture.ts";
import { useIdleStreamLivenessForFile } from "./helpers/bind-session-owner.ts";
import {
	powerLossDevice,
	removePowerLossDevices,
	stuck,
} from "./helpers/slot-sync-power-loss.ts";
import { updateHarness } from "./software-updates-preflight-harness.ts";

useIdleStreamLivenessForFile();
const { pinned } = aptEntryHarness();
afterEach(removePowerLossDevices);

for (const mode of ["standalone", "all-package"] as const) {
	test(`apt never launches in ${mode} mode before startup has read the saved copy failure`, async () => {
		await powerLossDevice(stuck("slot-sync-unit-absent"));
		resetOrchestratorRuntimeForTest();
		if (mode === "all-package") await pinned([sample("eth0", "ethernet", 6)]);
		await using h = await updateHarness();
		let launches = 0;
		spyOn(transaction, "runDetachedAptAll").mockImplementation(async () => {
			launches++;
			return 100;
		});
		let checked:
			| Parameters<Parameters<typeof setSoftwareUpdateCheckRunner>[0]>[0]
			| undefined;
		setSoftwareUpdateCheckRunner((callback) => {
			checked = callback;
			return true;
		});
		const outcome = startSoftwareUpdate();
		await checked?.(null, 0);
		expect(launches + h.launches.length).toBe(0);
		expect(await h.marker()).toBe(h.markerBefore);
		expect(outcome).toEqual({ started: false, reason: "check_unavailable" });
	});
}
