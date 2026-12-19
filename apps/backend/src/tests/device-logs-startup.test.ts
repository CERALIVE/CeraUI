import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardNonCritical } from "../helpers/boot-guard.ts";
import * as logging from "../helpers/logger.ts";
import {
	initLogSettings,
	setLogSettingsDirForTest,
} from "../modules/device-logs/settings.ts";
import { executeMain } from "./helpers/main-entrypoint.ts";

const savedSettings = { maxAgeDays: 7, maxSizeMb: 32, detail: "info" } as const;
let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ceraui-device-log-startup-"));
	setLogSettingsDirForTest(dir);
});

afterEach(() => {
	setLogSettingsDirForTest(null);
	rmSync(dir, { recursive: true, force: true });
});

describe("device log startup wiring", () => {
	test.each(
		["production", "development", "test"].flatMap((mode) =>
			(["info", "debug", null] as const).map((detail) => ({
				mode,
				detail,
				setting: detail ?? "missing file",
			})),
		),
	)(
		"executes one awaited guarded detail init for $setting immediately after CPU in $mode",
		async ({ mode, detail }) => {
			if (detail !== null) {
				writeFileSync(
					join(dir, "log-settings.json"),
					JSON.stringify({ ...savedSettings, detail }),
				);
			}
			const expectedDetail = detail ?? "debug";
			const calls: string[] = [];
			const setDetail = spyOn(logging, "setJournalDetail").mockImplementation(
				(detail) => {
					calls.push(`detail:${detail}`);
				},
			);
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const guarded: typeof guardNonCritical = (subsystem, run, overrides) => {
				if (subsystem === "log-settings") calls.push("guard:log-settings");
				return guardNonCritical(subsystem, run, overrides).then(
					async (result) => {
						if (subsystem === "log-settings") {
							entered.resolve();
							await gate.promise;
							calls.push("guard:complete");
						}
						return result;
					},
				);
			};
			let startupFinished: Promise<void> | undefined;

			try {
				const startup = executeMainBoot(guarded, mode, calls);
				startupFinished = startup;
				let settled = false;
				void startup.then(() => {
					settled = true;
				});
				await Promise.race([entered.promise, startup]);
				expect(settled).toBe(false);
				expect(calls).toEqual([
					"server",
					"cpu",
					"statement",
					"guard:log-settings",
					"init",
					`detail:${expectedDetail}`,
				]);
				expect(setDetail).toHaveBeenCalledTimes(1);
				expect(setDetail).toHaveBeenNthCalledWith(1, expectedDetail);

				gate.resolve();
				await startup;
				expect(settled).toBe(true);
				expect(calls).toEqual([
					"server",
					"cpu",
					"statement",
					"guard:log-settings",
					"init",
					`detail:${expectedDetail}`,
					"guard:complete",
					"statement",
					"statement",
					"encoder",
					"ready",
				]);
				expect(setDetail).toHaveBeenCalledTimes(1);
				expect(setDetail).toHaveBeenNthCalledWith(1, expectedDetail);
			} finally {
				gate.resolve();
				await startupFinished;
				setDetail.mockRestore();
			}
		},
	);

	test("a direct second init reapplies detail per the todo contract", () => {
		writeFileSync(
			join(dir, "log-settings.json"),
			JSON.stringify(savedSettings),
		);
		const setDetail = spyOn(logging, "setJournalDetail");
		try {
			initLogSettings();
			initLogSettings();
			expect(setDetail).toHaveBeenCalledTimes(2);
			expect(setDetail).toHaveBeenNthCalledWith(1, "info");
			expect(setDetail).toHaveBeenNthCalledWith(2, "info");
		} finally {
			setDetail.mockRestore();
		}
	});
});

function executeMainBoot(
	guard: typeof guardNonCritical,
	mode: string,
	calls: string[],
): Promise<void> {
	let betweenCpuAndEncoder = false;
	const collaborators: Record<string, unknown> = {
		guardNonCritical: guard,
		runCritical: async (_name: string, run: () => unknown) => run(),
		isDevelopment: () => mode === "development",
		shouldUseMocks: () => false,
		isRealDevice: () => false,
		backendSingletonApplies: () => false,
		initServer: () => calls.push("server"),
		initCpu: () => {
			calls.push("cpu");
			betweenCpuAndEncoder = true;
		},
		initEncoderLoad: () => {
			calls.push("encoder");
			betweenCpuAndEncoder = false;
		},
		formatReadyLine: () => calls.push("ready"),
		setJournalDetail: logging.setJournalDetail,
	};
	return executeMain({
		globals: {
			process: { env: { NODE_ENV: mode }, cwd: () => dir, on: () => {} },
			setInterval: () => ({ unref: () => {} }),
		},
		resolve: (name, module) =>
			name === "initLogSettings" &&
			module === "./modules/device-logs/settings.ts"
				? () => {
						calls.push("init");
						initLogSettings();
					}
				: collaborators[name],
		beforeStatement: () => {
			if (betweenCpuAndEncoder) calls.push("statement");
		},
	});
}
