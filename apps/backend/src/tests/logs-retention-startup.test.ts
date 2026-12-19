import { expect, test } from "bun:test";
import { guardNonCritical } from "../helpers/boot-guard.ts";
import {
	getBootReadiness,
	resetBootReadiness,
} from "../modules/system/readiness.ts";
import { executeMain } from "./helpers/main-entrypoint.ts";

test.each(["production", "development", "test"])(
	"retention is awaited immediately after settings and fails soft in %s",
	async (mode) => {
		for (const fails of [false, true]) {
			resetBootReadiness();
			const order: string[] = [];
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const startup = executeStartup(mode, {
				initServer: () => order.push("server"),
				initLogSettings: () => order.push("settings"),
				initLogRetention: async () => {
					order.push("retention");
					entered.resolve();
					await release.promise;
					if (fails) throw new Error("retention filesystem unavailable");
				},
				initEncoderLoad: () => order.push("encoder"),
				guardNonCritical: (name: string, run: () => void | Promise<void>) => {
					if (name === "log-retention") order.push("guard:log-retention");
					return guardNonCritical(name, run, {
						logger: { info() {}, error() {} },
					});
				},
			});
			try {
				await Promise.race([entered.promise, startup]);
				expect(order).toEqual([
					"server",
					"settings",
					"guard:log-retention",
					"retention",
				]);
				release.resolve();
				await startup;
				expect(order).toEqual([
					"server",
					"settings",
					"guard:log-retention",
					"retention",
					"encoder",
				]);
				expect(getBootReadiness().degradedSubsystems).toEqual(
					fails ? ["log-retention"] : [],
				);
			} finally {
				release.resolve();
				await startup;
				resetBootReadiness();
			}
		}
	},
);

function executeStartup(
	mode: string,
	collaborators: Record<string, unknown>,
): Promise<void> {
	const dependencies: Record<string, unknown> = {
		runCritical: async (_name: string, run: () => unknown) => run(),
		isDevelopment: () => mode === "development",
		shouldUseMocks: () => false,
		isRealDevice: () => false,
		backendSingletonApplies: () => false,
		...collaborators,
	};
	return executeMain({
		globals: {
			process: { env: { NODE_ENV: mode }, cwd: () => "/tmp", on() {} },
			setInterval: () => ({ unref() {} }),
		},
		resolve: (name) => dependencies[name],
	});
}
