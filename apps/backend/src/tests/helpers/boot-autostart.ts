import { expect, spyOn } from "bun:test";
import fs from "node:fs";
import { call } from "@orpc/server";
import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../../modules/config.ts";
import * as bootId from "../../modules/streaming/armed-stream-marker.ts";
import * as intent from "../../modules/streaming/operator-stop-intent.ts";
import * as srtla from "../../modules/streaming/srtla.ts";
import * as owner from "../../modules/streaming/stream-session-orchestrator.ts";
import {
	AUTOSTART_CHECK_FILE,
	checkAutoStartStream,
	prepareBootAutostart,
} from "../../modules/streaming/streamloop/autostart.ts";
import * as update from "../../modules/system/update-reboot-note.ts";
import * as notifications from "../../modules/ui/notifications.ts";
import { createContext } from "../../rpc/context.ts";
import {
	setAutostartAfterUpdateProcedure,
	setAutostartProcedure,
} from "../../rpc/procedures/system.procedure.ts";
import { scratchWorkingDirectory } from "./scratch-working-directory.ts";
import { statusClient } from "./status-client.ts";

export const turn = () => new Promise<void>((done) => setImmediate(done));

export async function change(value: boolean, afterUpdate = false) {
	const context = createContext(statusClient(() => undefined));
	if (afterUpdate) {
		const applied = { autostart_after_update: value };
		expect(
			await call(setAutostartAfterUpdateProcedure, applied, { context }),
		).toEqual({ success: true, applied });
	} else {
		const applied = { autostart: value };
		expect(await call(setAutostartProcedure, applied, { context })).toEqual({
			success: true,
			applied,
		});
	}
	const key = afterUpdate ? "autostart_after_update" : "autostart";
	expect(JSON.parse(fs.readFileSync(getConfigFilePath(), "utf8"))[key]).toBe(
		value,
	);
}

/** Keep real note consumption and atomic config saves inside the same private boot. */
export function bootFixture() {
	const scratch = scratchWorkingDirectory();
	const config = getConfig();
	const { autostart, autostart_after_update } = config;
	const previous = getConfigFilePath();
	setConfigFilePath(`${process.cwd()}/settings.json`);
	Object.assign(config, { autostart: true, autostart_after_update: false });
	const { existsSync, writeFileSync } = fs;
	const marker = "service-restarted";
	const state = { fail: false };
	const exists = spyOn(fs, "existsSync").mockImplementation((path) =>
		existsSync(path === AUTOSTART_CHECK_FILE ? marker : path),
	);
	const write = spyOn(fs, "writeFileSync").mockImplementation(
		(path, ...rest) => {
			if (path === AUTOSTART_CHECK_FILE && state.fail)
				throw new Error("marker fault");
			writeFileSync(path === AUTOSTART_CHECK_FILE ? marker : path, ...rest);
		},
	);
	const id = spyOn(bootId, "readSystemBootId").mockReturnValue("current");
	const links = spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.1"]);
	const start = spyOn(owner, "startStreamSession").mockResolvedValue({
		result: "started",
		attemptId: "boot",
	});
	const notice = spyOn(
		notifications,
		"notificationBroadcast",
	).mockImplementation(() => undefined);
	return {
		state,
		marker,
		links,
		start,
		notice,
		async trigger() {
			const current = intent.captureOperatorStopIntent();
			await checkAutoStartStream(current, prepareBootAutostart(current));
			await turn();
		},
		[Symbol.dispose]() {
			intent.noteOperatorStopIntent();
			update.dropUpdateReboot();
			for (const spy of [exists, write, id, links, start, notice])
				spy.mockRestore();
			Object.assign(config, { autostart, autostart_after_update });
			setConfigFilePath(previous);
			scratch[Symbol.dispose]();
		},
	};
}
