import { afterAll, beforeEach, mock, spyOn } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as modemControl from "@ceralive/modem-control";
import { loadJsonConfigSync } from "../helpers/config-loader.ts";
import {
	SETUP_CONFIG_DEFAULTS,
	setupConfigSchema,
} from "../helpers/config-schemas.ts";
import { setCredentialStoreState } from "../helpers/credential-store-state.ts";
import { readMutationUdevExportDb } from "../modules/modems/modem-id-path-source.ts";
import { setSavedUpdateStateRead } from "../modules/system/package-install-hold.ts";
import { setStreamReconciliationCompletedForTest } from "../modules/system/stream-reconciliation-latch.ts";

// Isolated globals still share /run; seed ownership only from this file's sentinel.
const runtimeRoot = mkdtempSync(join(tmpdir(), "ceraui-backend-test-"));
const previousStreamingMarker = process.env.CERALIVE_STREAMING_MARKER;
process.env.CERALIVE_STREAMING_MARKER = join(runtimeRoot, "streaming");
const previousEventsDir = process.env.CERALIVE_EVENTS_DIR;
process.env.CERALIVE_EVENTS_DIR = join(runtimeRoot, "events");

const setup = await loadJsonConfigSync(
	"setup.json",
	setupConfigSchema,
	SETUP_CONFIG_DEFAULTS,
	false,
);
mock.module("../modules/setup.ts", () => ({ setup }));
// A test process models a booted backend whose stream reconciliation returned;
// suites that exercise the pre-reconciliation window close the latch themselves.
setStreamReconciliationCompletedForTest(true);
// The same for the saved update state the package launcher waits for.
setSavedUpdateStateRead(true);
// The same for the credential stores the log export waits for.
setCredentialStoreState("hotspot", "ready");
setCredentialStoreState("modem", "ready");

const createUsbEnumerator = modemControl.createUsbEnumerator;
function isolateModemEnumeration(): void {
	spyOn(modemControl, "createUsbEnumerator").mockImplementation((deps) => {
		const reader = deps?.readUdevDatabase;
		return createUsbEnumerator({
			...deps,
			readUdevDatabase:
				reader === undefined || reader === readMutationUdevExportDb
					? async () => "P: /devices/test-usb/usb1\nE: DEVTYPE=usb_device\n"
					: reader,
		});
	});
}
// Isolate default USB readers without replacing parsing or journal persistence.
isolateModemEnumeration();
beforeEach(isolateModemEnumeration);

afterAll(async () => {
	await Bun.sleep(0);
	await rm("stream.armed.json", { force: true });
	await rm("update-reboot.pending", { force: true });
	if (previousStreamingMarker === undefined)
		delete process.env.CERALIVE_STREAMING_MARKER;
	else process.env.CERALIVE_STREAMING_MARKER = previousStreamingMarker;
	if (previousEventsDir === undefined) delete process.env.CERALIVE_EVENTS_DIR;
	else process.env.CERALIVE_EVENTS_DIR = previousEventsDir;
	await rm(runtimeRoot, { recursive: true, force: true });
});
