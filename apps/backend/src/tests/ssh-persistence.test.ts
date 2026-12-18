/*
 * SSH boot persistence — the SECOND axis beside start/stop.
 *
 * A shipped bench board was measured `systemctl is-active ssh` = `active` beside
 * `systemctl is-enabled ssh` = `disabled`: SSH worked, looked healthy, and would
 * have vanished on the next reboot with nothing on any surface saying so. CeraUI
 * only ever ran `start`/`stop`, so an operator could not commit SSH to boot at
 * all, and could not see that it was not committed.
 *
 * What this suite pins is the SEPARATION, in both directions — the two axes share
 * a unit and must never share a verb:
 *
 *   - `setSshPersistent` runs `enable`/`disable` and provably NEVER `start`/`stop`;
 *   - `startStopSsh` runs `start`/`stop` and provably NEVER `enable`/`disable`;
 *   - `--now` (which would fuse them back together) appears nowhere in the module.
 *
 * The seam spies prove which VERB fired; the source gate proves the ARGV the
 * default runner builds, which no seam can observe because the seam is what
 * replaces it.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";

import { SpawnTimeoutError } from "../helpers/bounded-spawn.ts";
import { runtimeConfigSchema } from "../helpers/config-schemas.ts";
import { initMockService, shouldUseMocks } from "../mocks/mock-service.ts";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { bootRuntimeConfig } from "../modules/config-boot.ts";
import { setup } from "../modules/setup.ts";
import {
	ensureSshPasswordSynced,
	getCachedSshStatus,
	getSshPasswordHash,
	getSshStatus,
	parseSystemctlIsEnabled,
	reconcileSshPersistence as reconcile,
	resetMockSshState,
	resetSshPersistenceRunner,
	resetSshServiceRunner,
	type SshStatusDeps,
	setSshPasswordHash,
	setSshPersistenceRunner,
	setSshPersistent,
	setSshServiceRunner,
	startStopSsh,
} from "../modules/system/ssh.ts";

// ── fixtures ────────────────────────────────────────────────────────────────

const SHADOW = "produser:$6$abc$hashvalue:19000:0:99999:7:::\n";

function stubWs(): WebSocket {
	return { send: () => {} } as unknown as WebSocket;
}

/** Deterministic status deps so no probe ever reaches a real systemctl. */
function statusDeps(
	over: { active?: boolean; enabled?: boolean } = {},
): Partial<SshStatusDeps> {
	return {
		systemctlIsActive: async () => ({
			stdout: over.active === false ? "inactive" : "active",
			stderr: "",
		}),
		systemctlIsEnabled: async () => ({
			stdout: over.enabled ? "enabled" : "disabled",
			stderr: "",
		}),
		readShadow: () => SHADOW,
		broadcast: () => {},
	};
}

let savedNodeEnv: string | undefined;
let savedMockMode: string | undefined;
let savedDeviceType: string | undefined;
let savedSshUser: string | undefined;
let savedSshPass: string | undefined;
let savedPersistent: boolean | undefined;
let savedHash: string | undefined;
let savedConfigPath: string;
let configRoot: string;

function reconcileSshPersistence(
	passwordSynced: boolean,
	deps: Partial<SshStatusDeps>,
) {
	return reconcile(passwordSynced, {
		...deps,
		bootMarkerPath: join(configRoot, "ssh-persistence-reconciled"),
	});
}

beforeEach(() => {
	savedNodeEnv = process.env.NODE_ENV;
	savedMockMode = process.env.MOCK_MODE;
	savedDeviceType = process.env.CERALIVE_DEVICE_TYPE;
	savedSshUser = setup.ssh_user;
	savedSshPass = getConfig().ssh_pass;
	savedPersistent = getConfig().ssh_persistent;
	savedHash = getSshPasswordHash();
	savedConfigPath = getConfigFilePath();
	configRoot = mkdtempSync(join(tmpdir(), "ssh-persistence-"));
	setConfigFilePath(join(configRoot, "config.json"));
	delete getConfig().ssh_persistent;
	saveConfig();
	resetMockSshState();
});

afterEach(() => {
	resetSshPersistenceRunner();
	resetSshServiceRunner();
	resetMockSshState();

	const restore = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	restore("NODE_ENV", savedNodeEnv);
	restore("MOCK_MODE", savedMockMode);
	restore("CERALIVE_DEVICE_TYPE", savedDeviceType);
	setup.ssh_user = savedSshUser;
	getConfig().ssh_pass = savedSshPass;
	if (savedPersistent === undefined) delete getConfig().ssh_persistent;
	else getConfig().ssh_persistent = savedPersistent;
	setSshPasswordHash(savedHash);
	setConfigFilePath(savedConfigPath);
	rmSync(configRoot, { recursive: true, force: true });
});

/** Production mode: the real runner seams fire, the mock branch is skipped. */
function enterProd(): void {
	process.env.NODE_ENV = "production";
	delete process.env.MOCK_MODE;
	delete process.env.CERALIVE_DEVICE_TYPE;
	setup.ssh_user = "produser";
	getConfig().ssh_pass = "preset";
}

// ── the verb, and only the verb ──────────────────────────────────────────────

describe("setSshPersistent — the enable/disable verb", () => {
	test("enabling runs `enable` and NEVER start/stop", async () => {
		enterProd();
		const persistence: string[] = [];
		const service: string[] = [];
		setSshPersistenceRunner(async (a) => {
			persistence.push(a);
		});
		setSshServiceRunner(async (a) => {
			service.push(a);
		});

		const ok = await setSshPersistent(true, statusDeps({ enabled: true }));

		expect(ok).toBe(true);
		expect(persistence).toEqual(["enable"]);
		expect(service).toEqual([]);
		expect(getConfig().ssh_persistent).toBe(true);
		expect(storedChoice()).toBe(true);
	});

	test("disabling runs `disable` and NEVER start/stop", async () => {
		enterProd();
		const persistence: string[] = [];
		const service: string[] = [];
		setSshPersistenceRunner(async (a) => {
			persistence.push(a);
		});
		setSshServiceRunner(async (a) => {
			service.push(a);
		});

		const ok = await setSshPersistent(false, statusDeps({ enabled: false }));

		expect(ok).toBe(true);
		expect(persistence).toEqual(["disable"]);
		expect(service).toEqual([]);
		expect(getConfig().ssh_persistent).toBe(false);
		expect(storedChoice()).toBe(false);
	});

	test("a refused systemctl reports failure rather than a silent success", async () => {
		enterProd();
		setSshPersistenceRunner(async () => {
			throw new Error("systemctl failed");
		});

		expect(await setSshPersistent(true, statusDeps({ enabled: false }))).toBe(
			false,
		);
		expect(storedChoice()).toBeUndefined();
	});

	test("the device's own re-probe decides — an unchanged unit is NOT success", async () => {
		enterProd();
		setSshPersistenceRunner(async () => {});

		// The runner resolved, but the unit still reports `disabled`: the request
		// did not take, so the caller must not be told it did.
		expect(await setSshPersistent(true, statusDeps({ enabled: false }))).toBe(
			false,
		);
		expect(storedChoice()).toBeUndefined();
	});

	test("an unreadable re-probe never commits a disable request", async () => {
		enterProd();
		getConfig().ssh_persistent = true;
		saveConfig();
		let unitEnabled = true;
		let probeFailed = false;
		setSshPersistenceRunner(async (action) => {
			unitEnabled = action === "enable";
		});

		const ok = await setSshPersistent(false, {
			...statusDeps(),
			systemctlIsEnabled: async () => {
				if (!unitEnabled && !probeFailed) {
					probeFailed = true;
					throw new Error("systemctl unavailable");
				}
				return { stdout: unitEnabled ? "enabled" : "disabled", stderr: "" };
			},
		});

		expect(probeFailed).toBe(true);
		expect(ok).toBe(false);
		expect(storedChoice()).toBe(true);
		expect(unitEnabled).toBe(true);
	});

	test.each([
		["command error", false],
		["command error", true],
		["command timeout", false],
		["command timeout", true],
		["confirmation timeout", true],
		["partial effect", true],
	] as const)(
		"restores the unit after %s changes enabled=%p",
		async (fault, initiallyEnabled) => {
			enterProd();
			getConfig().ssh_persistent = initiallyEnabled;
			saveConfig();
			const previous = initiallyEnabled ? "enabled" : "disabled";
			const requested = initiallyEnabled ? "disabled" : "enabled";
			let state: string = previous;
			let forwardAttempted = false;
			let faultReached = false;
			setSshPersistenceRunner(async (action) => {
				if (forwardAttempted) {
					state = action === "enable" ? "enabled" : "disabled";
					return;
				}
				forwardAttempted = true;
				state = fault === "partial effect" ? "enabled-runtime" : requested;
				if (fault === "command error") {
					faultReached = true;
					throw Object.assign(new Error("reload failed after link change"), {
						code: 1,
					});
				}
				if (fault === "command timeout") {
					faultReached = true;
					throw new SpawnTimeoutError(`systemctl ${action} ssh`);
				}
			});
			const deps = {
				...statusDeps(),
				systemctlIsEnabled: async () => {
					if (fault === "confirmation timeout" && state === requested) {
						faultReached = true;
						throw Object.assign(
							new SpawnTimeoutError("systemctl is-enabled ssh", requested),
							{ stdout: requested },
						);
					}
					if (state === "enabled-runtime") faultReached = true;
					return { stdout: state, stderr: "" };
				},
			};

			const success = await setSshPersistent(!initiallyEnabled, deps);
			saveConfig();
			expect({
				faultReached,
				success,
				state,
				enabled: getCachedSshStatus()?.enabled,
				saved: storedChoice(),
			}).toEqual({
				faultReached: true,
				success: false,
				state: previous,
				enabled: initiallyEnabled,
				saved: initiallyEnabled,
			});
		},
	);

	test.each([false, true])(
		"after a failed command and rollback, publishes only a readable unit status (unreadable=%p)",
		async (unreadable) => {
			enterProd();
			getConfig().ssh_persistent = true;
			saveConfig();
			let unitEnabled = true;
			let rollbackAttempted = false;
			const broadcasts: boolean[] = [];
			setSshPersistenceRunner(async (action) => {
				if (action === "enable") {
					rollbackAttempted = true;
					throw new Error("could not restore the unit");
				}
				unitEnabled = false;
				throw Object.assign(new Error("reload failed after link removal"), {
					code: 1,
				});
			});
			const deps = {
				...statusDeps(),
				systemctlIsEnabled: async () => ({
					stdout:
						rollbackAttempted && unreadable
							? ""
							: unitEnabled
								? "enabled"
								: "disabled",
					stderr: "",
				}),
				broadcast: ({ enabled }: { enabled: boolean }) =>
					broadcasts.push(enabled),
			};
			await getSshStatus(deps);
			expect(await setSshPersistent(false, deps)).toBe(false);
			expect(rollbackAttempted).toBe(true);
			expect(broadcasts).toEqual(unreadable ? [true] : [true, false]);
			saveConfig();
			expect(storedChoice()).toBe(true);
		},
	);

	test.each([
		[false, false],
		[true, true],
		[undefined, false],
		[true, false],
	] as const)(
		"a failed config write keeps saved choice %p and restores unit enabled=%p",
		async (savedChoice, initiallyEnabled) => {
			enterProd();
			const config = getConfig();
			config.ssh_persistent = savedChoice;
			saveConfig();
			const configPath = getConfigFilePath();
			const before = readFileSync(configPath, "utf8");
			const blockedPath = join(configRoot, "blocked.json");
			mkdirSync(blockedPath); // The atomic writer cannot rename a file over a directory.
			setConfigFilePath(blockedPath);

			let unitEnabled = initiallyEnabled;
			const serviceCalls: string[] = [];
			setSshServiceRunner(async (action) => {
				serviceCalls.push(action);
			});
			setSshPersistenceRunner(async (action) => {
				unitEnabled = action === "enable";
			});
			const deps = {
				...statusDeps({ active: true }),
				systemctlIsEnabled: async () => ({
					stdout: unitEnabled ? "enabled" : "disabled",
					stderr: "",
				}),
			};
			const success = await setSshPersistent(!initiallyEnabled, deps);
			const choiceAfterFailure = getConfig().ssh_persistent;
			const statusAfterFailure = getCachedSshStatus();

			setConfigFilePath(configPath);
			expect(readFileSync(configPath, "utf8")).toBe(before);
			const autostart = config.autostart;
			try {
				config.autostart = !autostart;
				saveConfig();
				const saved = runtimeConfigSchema.parse(
					JSON.parse(readFileSync(configPath, "utf8")),
				);
				expect({
					success,
					choiceAfterFailure,
					unitEnabled,
					statusEnabled: statusAfterFailure?.enabled,
					statusActive: statusAfterFailure?.active,
					serviceCalls,
					saved: saved.ssh_persistent,
					autostart: saved.autostart,
				}).toEqual({
					success: false,
					choiceAfterFailure: savedChoice,
					unitEnabled: initiallyEnabled,
					statusEnabled: initiallyEnabled,
					statusActive: true,
					serviceCalls: [],
					saved: savedChoice,
					autostart: !autostart,
				});
			} finally {
				config.autostart = autostart;
			}
		},
	);

	test("a choice whose directory flush fails after the rename stays saved through the next boot", async () => {
		// Given a disabled unit and storage that fails the flush after the config rename.
		enterProd();
		getConfig().ssh_persistent = false;
		saveConfig();
		let unitEnabled = false;
		let commanded = false;
		const commands: string[] = [];
		setSshPersistenceRunner(async (action) => {
			commands.push(action);
			commanded = true;
			unitEnabled = action === "enable";
		});
		setSshServiceRunner(async (action) => {
			commands.push(action);
		});
		const deps = {
			...statusDeps({ active: true }),
			systemctlIsEnabled: async () => ({
				stdout: unitEnabled ? "enabled" : "disabled",
				stderr: "",
			}),
		};
		const native = fs.fsyncSync;
		const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
			if (commanded && fs.fstatSync(fd).isDirectory())
				throw Object.assign(new Error("directory sync failed"), {
					code: "EIO",
				});
			native(fd);
		});
		// When the operator enables SSH at boot.
		let saved: boolean;
		try {
			saved = await setSshPersistent(true, deps);
		} finally {
			sync.mockRestore();
		}
		const unitAfterSave = unitEnabled;
		// Then the answer, the stored choice and the unit after a reboot all agree.
		expect(
			await bootRuntimeConfig({
				onDamagedReset: () => {},
				sleep: async () => {},
			}),
		).toBe("loaded");
		await reconcileSshPersistence(true, deps);
		expect({
			saved,
			unitAfterSave,
			stored: storedChoice(),
			unitAfterBoot: unitEnabled,
			commands,
		}).toEqual({
			saved: true,
			unitAfterSave: true,
			stored: true,
			unitAfterBoot: true,
			commands: ["enable"],
		});
	});

	test("a failed rollback reports the actual unit state without saving it", async () => {
		enterProd();
		getConfig().ssh_persistent = false;
		saveConfig();
		const configPath = getConfigFilePath();
		const blockedPath = join(configRoot, "blocked.json");
		mkdirSync(blockedPath);
		setConfigFilePath(blockedPath);

		let unitEnabled = false;
		const calls: string[] = [];
		setSshPersistenceRunner(async (action) => {
			calls.push(action);
			if (action === "disable") throw new Error("rollback failed");
			unitEnabled = true;
		});
		const deps = {
			...statusDeps(),
			systemctlIsEnabled: async () => ({
				stdout: unitEnabled ? "enabled" : "disabled",
				stderr: "",
			}),
		};

		expect(await setSshPersistent(true, deps)).toBe(false);
		expect(calls).toEqual(["enable", "disable"]);
		expect(getCachedSshStatus()?.enabled).toBe(true);
		setConfigFilePath(configPath);
		saveConfig();
		expect(storedChoice()).toBe(false);
	});

	test.each([
		["command", "reload"],
		["save", "reload"],
		["command", "damaged rebuild"],
		["save", "damaged rebuild"],
	] as const)(
		"a rejected enable with failed rollback cannot be adopted after %s failure and %s",
		async (fault, restart) => {
			enterProd();
			const configPath = getConfigFilePath();
			if (restart === "damaged rebuild") {
				getConfig().ssh_persistent = false;
				saveConfig();
			} else {
				expect(storedChoice()).toBeUndefined();
			}
			if (fault === "save") {
				const blockedPath = join(configRoot, "blocked.json");
				mkdirSync(blockedPath);
				setConfigFilePath(blockedPath);
			}

			let unitEnabled = false;
			const commands: string[] = [];
			setSshPersistenceRunner(async (action) => {
				commands.push(action);
				if (action === "disable") throw new Error("inverse refused");
				unitEnabled = true;
				if (fault === "command") throw new Error("failed after enabling");
			});
			const deps = {
				...statusDeps(),
				systemctlIsEnabled: async () => ({
					stdout: unitEnabled ? "enabled" : "disabled",
					stderr: "",
				}),
			};
			expect(await setSshPersistent(true, deps)).toBe(false);
			expect(commands).toEqual(["enable", "disable"]);
			expect(unitEnabled).toBe(true);

			setConfigFilePath(configPath);
			saveConfig();
			expect(storedChoice()).toBe(
				restart === "damaged rebuild" ? false : undefined,
			);
			if (restart === "damaged rebuild")
				writeFileSync(
					configPath,
					'{"autostart":"damaged","ssh_persistent":false}',
				);
			expect(
				await bootRuntimeConfig({
					onDamagedReset: () => {},
					sleep: async () => {},
				}),
			).toBe(restart === "reload" ? "loaded" : "first-run-after-damage");
			expect(getConfig().ssh_persistent).toBeUndefined();

			await reconcileSshPersistence(true, deps);
			expect(storedChoice()).toBeUndefined();
			expect(getConfig().ssh_persistent).toBeUndefined();
			expect(commands).toEqual(["enable", "disable"]);

			// A new, explicit choice can still commit; boot must not invent one.
			setSshPersistenceRunner(async (action) => {
				unitEnabled = action === "enable";
			});
			expect(await setSshPersistent(false, deps)).toBe(true);
			expect(storedChoice()).toBe(false);
			expect(unitEnabled).toBe(false);

			// The explicit save may have run on another slot. It is not proof the
			// first slot recovered, even if the shared config is later rebuilt.
			unitEnabled = true;
			writeFileSync(configPath, '{"autostart":"damaged"}');
			expect(
				await bootRuntimeConfig({
					onDamagedReset: () => {},
					sleep: async () => {},
				}),
			).toBe("first-run-after-damage");
			await reconcileSshPersistence(true, deps);
			expect(storedChoice()).toBeUndefined();
		},
	);

	test("boot can still adopt the unit after a confirmed rollback", async () => {
		enterProd();
		const configPath = getConfigFilePath();
		const blockedPath = join(configRoot, "blocked.json");
		mkdirSync(blockedPath);
		setConfigFilePath(blockedPath);

		let unitEnabled = false;
		setSshPersistenceRunner(async (action) => {
			unitEnabled = action === "enable";
		});
		const deps = {
			...statusDeps(),
			systemctlIsEnabled: async () => ({
				stdout: unitEnabled ? "enabled" : "disabled",
				stderr: "",
			}),
		};
		expect(await setSshPersistent(true, deps)).toBe(false);
		expect(unitEnabled).toBe(false);
		setConfigFilePath(configPath);
		expect(storedChoice()).toBeUndefined();
		await reconcileSshPersistence(true, deps);
		expect(storedChoice()).toBe(false);
	});

	test("refuses to change the unit if restart protection cannot be written", async () => {
		enterProd();
		mkdirSync(join(configRoot, "ssh-persistence.pending"));
		const calls: string[] = [];
		setSshPersistenceRunner(async (action) => {
			calls.push(action);
		});

		expect(await setSshPersistent(true, statusDeps({ enabled: false }))).toBe(
			false,
		);
		expect(calls).toEqual([]);
		expect(storedChoice()).toBeUndefined();
	});

	test("refuses to change the unit if restart protection cannot be flushed", async () => {
		// Given storage whose directory flush fails.
		enterProd();
		const calls: string[] = [];
		setSshPersistenceRunner(async (action) => {
			calls.push(action);
		});
		const native = fs.fsyncSync;
		const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
			if (fs.fstatSync(fd).isDirectory())
				throw Object.assign(new Error("directory sync failed"), {
					code: "EIO",
				});
			native(fd);
		});
		// When the operator enables SSH at boot.
		let saved: boolean;
		try {
			saved = await setSshPersistent(true, statusDeps({ enabled: false }));
		} finally {
			sync.mockRestore();
		}
		// Then an undurable fence stops the change before the unit is touched.
		expect({ saved, calls, stored: storedChoice() }).toEqual({
			saved: false,
			calls: [],
			stored: undefined,
		});
	});

	test("refuses to change a runtime-only unit that enable/disable cannot restore", async () => {
		enterProd();
		let unitState = "enabled-runtime";
		setSshPersistenceRunner(async (action) => {
			unitState = action === "enable" ? "enabled" : "disabled";
		});
		const deps = {
			...statusDeps(),
			systemctlIsEnabled: async () => ({ stdout: unitState, stderr: "" }),
		};

		expect(await setSshPersistent(true, deps)).toBe(false);
		expect(unitState).toBe("enabled-runtime");
		expect(storedChoice()).toBeUndefined();
	});

	test("(dev) flips the mock flag with NO systemctl spawn", async () => {
		process.env.NODE_ENV = "development";
		delete process.env.MOCK_MODE;
		delete process.env.CERALIVE_DEVICE_TYPE;
		initMockService("multi-modem-wifi");
		expect(shouldUseMocks()).toBe(true);

		const persistence: string[] = [];
		setSshPersistenceRunner(async (a) => {
			persistence.push(a);
		});

		expect(await setSshPersistent(true)).toBe(true);
		expect(persistence).toEqual([]);
		expect(storedChoice()).toBeUndefined();
	});
});

// ── the two axes never move each other ───────────────────────────────────────

describe("the running state and the boot state are independent", () => {
	test("a persistence change leaves `active` alone", async () => {
		enterProd();
		setSshPersistenceRunner(async () => {});

		// The unit is running throughout; only `enabled` moves.
		await setSshPersistent(true, statusDeps({ active: true, enabled: false }));
		const before = await getSshStatus(
			statusDeps({ active: true, enabled: false }),
		);
		expect(before?.active).toBe(true);
		expect(before?.enabled).toBe(false);

		await setSshPersistent(true, statusDeps({ active: true, enabled: true }));
		const after = await getSshStatus(
			statusDeps({ active: true, enabled: true }),
		);
		expect(after?.active).toBe(true);
		expect(after?.enabled).toBe(true);
	});

	test("startStopSsh NEVER runs enable/disable, in either direction", async () => {
		enterProd();
		const persistence: string[] = [];
		const service: string[] = [];
		setSshPersistenceRunner(async (a) => {
			persistence.push(a);
		});
		setSshServiceRunner(async (a) => {
			service.push(a);
		});

		await startStopSsh(stubWs(), "start_ssh", statusDeps({ active: true }));
		await startStopSsh(
			stubWs(),
			"stop_ssh",
			statusDeps({ active: false, enabled: true }),
		);

		expect(service).toEqual(["start", "stop"]);
		expect(persistence).toEqual([]);
		expect(storedChoice()).toBeUndefined();
	});

	test("stopping the service does NOT clear the boot arming", async () => {
		enterProd();
		setSshServiceRunner(async () => {});

		await startStopSsh(
			stubWs(),
			"stop_ssh",
			statusDeps({ active: false, enabled: true }),
		);
		const status = await getSshStatus(
			statusDeps({ active: false, enabled: true }),
		);

		expect(status?.active).toBe(false);
		expect(status?.enabled).toBe(true);
	});
});

function storedChoice(): boolean | undefined {
	return runtimeConfigSchema.parse(
		JSON.parse(readFileSync(getConfigFilePath(), "utf8")),
	).ssh_persistent;
}

describe("SSH persistence request ordering", () => {
	test.each([
		[true, false],
		[false, true],
		[true, true],
		[false, false],
	] as const)(
		"a held %p confirmation cannot overwrite the later %p request",
		async (firstChoice, lastChoice) => {
			enterProd();
			let unitEnabled = !firstChoice;
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const deps: Partial<SshStatusDeps> = {
				...statusDeps(),
				systemctlIsEnabled: async () => ({
					stdout: unitEnabled ? "enabled" : "disabled",
					stderr: "",
				}),
			};
			setSshPersistenceRunner(async (action) => {
				unitEnabled = action === "enable";
			});
			const older = setSshPersistent(firstChoice, {
				...deps,
				systemctlIsActive: async () => {
					held.resolve();
					await release.promise;
					return { stdout: "active", stderr: "" };
				},
			});
			await held.promise;
			const later = setSshPersistent(lastChoice, deps);
			try {
				// Drain submitted work while the older probe is explicitly held.
				await new Promise<void>(setImmediate);
			} finally {
				release.resolve();
			}
			expect(await Promise.all([older, later])).toEqual([true, true]);

			const saved = storedChoice();
			const unitBeforeBoot = unitEnabled;
			const bootCommands: string[] = [];
			setSshPersistenceRunner(async (action) => {
				bootCommands.push(action);
				unitEnabled = action === "enable";
			});
			setSshServiceRunner(async (action) => {
				bootCommands.push(action);
			});
			await reconcileSshPersistence(true, deps);

			expect({ saved, unitBeforeBoot, bootCommands, unitEnabled }).toEqual({
				saved: lastChoice,
				unitBeforeBoot: lastChoice,
				bootCommands: lastChoice ? [] : ["stop"],
				unitEnabled: lastChoice,
			});
		},
	);

	test.each(["failed", "unconfirmed"] as const)(
		"after a request is %s, the next request still succeeds",
		async (outcome) => {
			enterProd();
			let unitEnabled = false;
			let attempts = 0;
			setSshPersistenceRunner(async (action) => {
				if (attempts++ === 0) {
					if (outcome === "failed")
						throw Object.assign(new Error("systemctl failed"), { code: 1 });
					return;
				}
				unitEnabled = action === "enable";
			});
			const deps = {
				...statusDeps(),
				systemctlIsEnabled: async () => ({
					stdout: unitEnabled ? "enabled" : "disabled",
					stderr: "",
				}),
			};

			expect(await setSshPersistent(true, deps)).toBe(false);
			expect(storedChoice()).toBeUndefined();
			expect(await setSshPersistent(true, deps)).toBe(true);
			expect(storedChoice()).toBe(true);
			expect(unitEnabled).toBe(true);
		},
	);

	test("a rejected request does not poison the next request", async () => {
		enterProd();
		setup.ssh_user = "-invalid";
		await expect(setSshPersistent(true)).rejects.toThrow("invalid ssh_user");
		setup.ssh_user = "produser";
		setSshPersistenceRunner(async () => {});

		expect(await setSshPersistent(false, statusDeps())).toBe(true);
		expect(storedChoice()).toBe(false);
	});

	test.each(["boot", "setter"] as const)(
		"a held %s writer cannot race the other persistence writer",
		async (firstOwner) => {
			enterProd();
			getConfig().ssh_persistent = firstOwner === "setter" ? false : undefined;
			let unitEnabled = false;
			const serviceCommands: string[] = [];
			setSshServiceRunner(async (action) => {
				serviceCommands.push(action);
			});
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const deps = {
				...statusDeps(),
				systemctlIsEnabled: async () => ({
					stdout: unitEnabled ? "enabled" : "disabled",
					stderr: "",
				}),
			};
			setSshPersistenceRunner(async (action) => {
				unitEnabled = action === "enable";
			});
			const first =
				firstOwner === "boot"
					? reconcileSshPersistence(true, {
							systemctlIsEnabled: async () => {
								const stdout = unitEnabled ? "enabled" : "disabled";
								held.resolve();
								await release.promise;
								return { stdout, stderr: "" };
							},
						})
					: setSshPersistent(true, {
							...deps,
							systemctlIsActive: async () => {
								held.resolve();
								await release.promise;
								return { stdout: "active", stderr: "" };
							},
						});
			await held.promise;
			const second =
				firstOwner === "boot"
					? setSshPersistent(true, deps)
					: reconcileSshPersistence(true, deps);
			try {
				await new Promise<void>(setImmediate);
			} finally {
				release.resolve();
			}
			await Promise.all([first, second]);

			expect(storedChoice()).toBe(true);
			expect(unitEnabled).toBe(true);
			expect(serviceCommands).toEqual([]);
		},
	);
});

describe("reconcileSshPersistence - persisted boot choice", () => {
	let calls: string[];

	beforeEach(() => {
		enterProd();
		calls = [];
		setSshPersistenceRunner(async (action) => {
			calls.push(action);
		});
		setSshServiceRunner(async (action) => {
			calls.push(action);
		});
	});

	test.each([
		["enabled", true],
		["disabled", false],
	] as const)(
		"first boot records %s without changing the unit",
		async (state, enabled) => {
			await reconcileSshPersistence(true, {
				systemctlIsEnabled: async () => {
					if (!enabled)
						throw Object.assign(new Error("exit 1"), { stdout: `${state}\n` });
					return { stdout: `${state}\n`, stderr: "" };
				},
			});

			expect(storedChoice()).toBe(enabled);
			expect(calls).toEqual([]);
		},
	);

	test("failed boot adoption does not leak into another config save", async () => {
		const configPath = getConfigFilePath();
		const blockedPath = join(configRoot, "blocked.json");
		mkdirSync(blockedPath);
		setConfigFilePath(blockedPath);

		await reconcileSshPersistence(true, statusDeps({ enabled: true }));
		setConfigFilePath(configPath);
		saveConfig();

		expect(storedChoice()).toBeUndefined();
		expect(calls).toEqual([]);
	});

	test.each([
		[true, false, ["enable", "start"]],
		[false, true, ["disable", "stop"]],
	] as const)(
		"stored %p reconciles a unit enabled=%p",
		async (choice, enabled, expected) => {
			getConfig().ssh_persistent = choice;
			saveConfig();
			const before = readFileSync(getConfigFilePath(), "utf8");

			await reconcileSshPersistence(true, statusDeps({ enabled }));

			expect(calls).toEqual([...expected]);
			expect(readFileSync(getConfigFilePath(), "utf8")).toBe(before);
		},
	);

	test.each([true, false])(
		"saved off stops an already running sshd with enabled=%p",
		async (enabled) => {
			getConfig().ssh_persistent = false;
			let active = true;
			setSshServiceRunner(async (action) => {
				calls.push(action);
				active = action === "start";
			});

			await reconcileSshPersistence(false, statusDeps({ enabled, active }));

			expect(active).toBe(false);
			expect(calls).toEqual(enabled ? ["disable", "stop"] : ["stop"]);
		},
	);

	test("saved off cancels a pending boot start even with the link gone", async () => {
		getConfig().ssh_persistent = false;
		let pendingStart = true;
		setSshServiceRunner(async (action) => {
			calls.push(action);
			pendingStart = action === "start";
		});

		// systemd can report inactive while an earlier boot start is waiting.
		await reconcileSshPersistence(
			true,
			statusDeps({ enabled: false, active: false }),
		);

		expect(calls).toEqual(["stop"]);
		expect(pendingStart).toBe(false);
	});

	test.each([false, true])(
		"backend restart preserves temporary SSH when boot began with saved %p",
		async (initialChoice) => {
			getConfig().ssh_persistent = initialChoice;
			await reconcileSshPersistence(
				true,
				statusDeps({ enabled: initialChoice }),
			);
			expect(calls).toEqual(initialChoice ? [] : ["stop"]);

			// The owner disables persistence and starts SSH for this boot.
			expect(await setSshPersistent(false, statusDeps())).toBe(true);
			expect(await startStopSsh(stubWs(), "start_ssh", statusDeps())).toBe(
				true,
			);
			calls.length = 0;

			// A restarted backend starts without this process's operator state.
			resetSshServiceRunner();
			setSshServiceRunner(async (action) => {
				calls.push(action);
			});

			// A stale link still needs removal, but the live service is deliberate.
			await reconcileSshPersistence(true, statusDeps({ enabled: true }));
			expect(calls).toEqual(["disable"]);
			expect(storedChoice()).toBe(false);
		},
	);

	test("the first boot reconciliation creates a missing marker directory", async () => {
		getConfig().ssh_persistent = false;
		const deps = {
			...statusDeps({ enabled: false }),
			bootMarkerPath: join(configRoot, "run", "ceralive", "reconciled"),
		};

		await reconcile(true, deps);
		await reconcile(true, deps);

		expect(calls).toEqual(["stop"]);
		expect(existsSync(deps.bootMarkerPath)).toBe(true);
	});

	test("a failed boot stop is retried before it counts as reconciled", async () => {
		getConfig().ssh_persistent = false;
		const deps = statusDeps({ enabled: false });
		setSshServiceRunner(async () => {
			throw new Error("stop failed");
		});
		await reconcileSshPersistence(true, deps);
		expect(existsSync(join(configRoot, "ssh-persistence-reconciled"))).toBe(
			false,
		);

		setSshServiceRunner(async (action) => {
			calls.push(action);
		});
		await reconcileSshPersistence(true, deps);
		await reconcileSshPersistence(true, deps);
		expect(calls).toEqual(["stop"]);
	});

	test.each([true, false])(
		"saved %p survives fallback to a link-only slot and back",
		async (choice) => {
			const currentSlot = { enabled: !choice, active: !choice };
			const deps = {
				...statusDeps(),
				systemctlIsEnabled: async () => ({
					stdout: currentSlot.enabled ? "enabled" : "disabled",
					stderr: "",
				}),
			};
			setSshPersistenceRunner(async (action) => {
				calls.push(action);
				currentSlot.enabled = action === "enable";
			});
			setSshServiceRunner(async (action) => {
				calls.push(action);
				currentSlot.active = action === "start";
			});
			getConfig().ssh_persistent = choice;
			saveConfig();

			// A boot of the older application loses the in-memory choice. Its
			// own link is slot-local, and in this case it leaves the file intact.
			delete getConfig().ssh_persistent;
			await bootRuntimeConfig({ onDamagedReset: () => {} });
			expect(getConfig().ssh_persistent).toBe(choice);
			await reconcileSshPersistence(true, deps);

			expect(currentSlot).toEqual({ enabled: choice, active: choice });
			expect(calls).toEqual(choice ? ["enable", "start"] : ["disable", "stop"]);
			expect(storedChoice()).toBe(choice);
		},
	);

	test.each(["masked", "masked-runtime", "enabled-runtime", "static"])(
		"migration leaves %p unrecorded and the unit untouched",
		async (state) => {
			await reconcileSshPersistence(true, {
				systemctlIsEnabled: async () => ({ stdout: state, stderr: "" }),
			});

			// A runtime mask or link can hide a persistent link, so none of these
			// is evidence of an operator choice.
			expect(storedChoice()).toBeUndefined();
			expect(calls).toEqual([]);
		},
	);

	test("an operator Start during the boot probe is not undone by the boot stop", async () => {
		getConfig().ssh_persistent = false;
		let releaseProbe = () => {};
		const probeHeld = new Promise<void>((resolve) => {
			releaseProbe = resolve;
		});
		let active = false;
		setSshServiceRunner(async (action) => {
			calls.push(action);
			active = action === "start";
		});

		const boot = reconcileSshPersistence(true, {
			systemctlIsEnabled: async () => {
				await probeHeld;
				return { stdout: "disabled", stderr: "" };
			},
		});
		expect(
			await startStopSsh(stubWs(), "start_ssh", statusDeps({ active: true })),
		).toBe(true);
		releaseProbe();
		await boot;

		expect(calls).toEqual(["start"]);
		expect(active).toBe(true);
		expect(existsSync(join(configRoot, "ssh-persistence-reconciled"))).toBe(
			true,
		);
	});

	test("a failed operator Stop leaves the boot stop for saved off in place", async () => {
		getConfig().ssh_persistent = false;
		setSshServiceRunner(async (action) => {
			calls.push(action);
			if (calls.length === 1) throw new Error("stop failed");
		});
		expect(
			await startStopSsh(stubWs(), "stop_ssh", statusDeps({ active: true })),
		).toBe(false);

		await reconcileSshPersistence(true, statusDeps({ enabled: false }));

		expect(calls).toEqual(["stop", "stop"]);
	});

	test("an operator Start waits for an in-flight boot stop", async () => {
		getConfig().ssh_persistent = false;
		let releaseStop = () => {};
		const stopHeld = new Promise<void>((resolve) => {
			releaseStop = resolve;
		});
		let stopEntered = () => {};
		const stopRunning = new Promise<void>((resolve) => {
			stopEntered = resolve;
		});
		let active = true;
		setSshServiceRunner(async (action) => {
			calls.push(action);
			if (action === "stop") {
				stopEntered();
				await stopHeld;
			}
			active = action === "start";
		});

		const boot = reconcileSshPersistence(true, statusDeps({ enabled: false }));
		await stopRunning;
		const start = startStopSsh(
			stubWs(),
			"start_ssh",
			statusDeps({ active: true }),
		);
		try {
			// Give the Start time to pass admission; it must not reach systemctl.
			await Bun.sleep(20);
			expect(calls).toEqual(["stop"]);
		} finally {
			releaseStop();
		}
		await boot;
		expect(await start).toBe(true);
		expect(calls).toEqual(["stop", "start"]);
		expect(active).toBe(true);
	});

	test("an operator Stop before boot reconciliation keeps saved on from starting", async () => {
		getConfig().ssh_persistent = true;
		expect(
			await startStopSsh(stubWs(), "stop_ssh", statusDeps({ active: false })),
		).toBe(true);

		await reconcileSshPersistence(true, statusDeps({ enabled: false }));

		// The boot link is still repaired; only the running service is left alone.
		expect(calls).toEqual(["stop", "enable"]);
	});

	test.each(["masked", "masked-runtime", "static", "enabled-runtime", ""])(
		"saved on preserves the unit and config when the probe reports %p",
		async (state) => {
			getConfig().ssh_persistent = true;
			const before = readFileSync(getConfigFilePath(), "utf8");
			await reconcileSshPersistence(true, {
				systemctlIsEnabled: async () => ({ stdout: state, stderr: "" }),
			});
			expect(calls).toEqual([]);
			expect(readFileSync(getConfigFilePath(), "utf8")).toBe(before);
		},
	);

	test("throwing systemctl never throws and never writes config", async () => {
		const before = readFileSync(getConfigFilePath(), "utf8");
		await expect(
			reconcileSshPersistence(true, {
				systemctlIsEnabled: async () => {
					throw new Error("systemctl unavailable");
				},
			}),
		).resolves.toBeUndefined();
		expect(calls).toEqual([]);
		expect(readFileSync(getConfigFilePath(), "utf8")).toBe(before);
	});

	test("saved off still stops at boot when the enablement probe throws", async () => {
		getConfig().ssh_persistent = false;
		saveConfig();
		const before = readFileSync(getConfigFilePath(), "utf8");

		await expect(
			reconcileSshPersistence(true, {
				systemctlIsEnabled: async () => {
					throw new Error("systemctl unavailable");
				},
			}),
		).resolves.toBeUndefined();

		expect(calls).toEqual(["stop"]);
		expect(readFileSync(getConfigFilePath(), "utf8")).toBe(before);
	});

	test("an empty enablement probe leaves the migration choice unset", async () => {
		await reconcileSshPersistence(true, {
			systemctlIsEnabled: async () => ({ stdout: " \n", stderr: "" }),
		});
		expect(calls).toEqual([]);
		expect(storedChoice()).toBeUndefined();
	});

	test.each([true, false])(
		"a throwing persistence runner preserves choice=%p and still stops for off",
		async (choice) => {
			getConfig().ssh_persistent = choice;
			saveConfig();
			const before = readFileSync(getConfigFilePath(), "utf8");
			setSshPersistenceRunner(async () => {
				throw new Error("systemctl failed");
			});

			await expect(
				reconcileSshPersistence(true, statusDeps({ enabled: !choice })),
			).resolves.toBeUndefined();

			expect(calls).toEqual(choice ? [] : ["stop"]);
			expect(readFileSync(getConfigFilePath(), "utf8")).toBe(before);
		},
	);

	test("temporary start never commits a boot choice", async () => {
		await startStopSsh(stubWs(), "start_ssh", statusDeps({ active: true }));
		expect(calls).toEqual(["start"]);
		expect(getConfig().ssh_persistent).toBeUndefined();
		expect(storedChoice()).toBeUndefined();
	});

	test("stored enabled without a password neither enables nor starts", async () => {
		getConfig().ssh_persistent = true;
		getConfig().ssh_pass = undefined;

		await reconcileSshPersistence(true, statusDeps({ enabled: false }));

		expect(calls).toEqual([]);
	});

	test.each([true, false])(
		"a rebuilt damaged config learns enabled=%p and leaves the unit alone",
		async (enabled) => {
			writeFileSync(
				getConfigFilePath(),
				JSON.stringify({ autostart: "damaged", ssh_persistent: !enabled }),
			);
			await bootRuntimeConfig({
				onDamagedReset: () => {},
				sleep: async () => {},
			});
			expect(getConfig().ssh_persistent).toBeUndefined();

			await reconcileSshPersistence(true, statusDeps({ enabled }));

			expect(storedChoice()).toBe(enabled);
			expect(calls).toEqual([]);
		},
	);

	test("a failed password sync prevents both enabling and starting", async () => {
		getConfig().ssh_persistent = true;
		setSshPasswordHash("$6$old$hash");
		const synced = await ensureSshPasswordSynced({
			readShadow: () => SHADOW,
			applyPassword: async () => {
				throw new Error("passwd failed");
			},
		});

		expect(synced).toBe(false);
		await reconcileSshPersistence(synced, statusDeps({ enabled: false }));
		expect(calls).toEqual([]);
	});

	test("mocks never probe, change the unit, or save config", async () => {
		process.env.NODE_ENV = "development";
		initMockService("multi-modem-wifi");
		let probes = 0;
		const before = readFileSync(getConfigFilePath(), "utf8");

		await reconcileSshPersistence(true, {
			systemctlIsEnabled: async () => {
				probes++;
				return { stdout: "enabled", stderr: "" };
			},
		});

		expect(probes).toBe(0);
		expect(calls).toEqual([]);
		expect(readFileSync(getConfigFilePath(), "utf8")).toBe(before);
	});
});

// ── the is-enabled reading ───────────────────────────────────────────────────

describe("parseSystemctlIsEnabled", () => {
	test("only the exact word `enabled` is persistence", () => {
		expect(parseSystemctlIsEnabled("enabled")).toBe(true);
		expect(parseSystemctlIsEnabled("enabled\n")).toBe(true);
		expect(parseSystemctlIsEnabled("  enabled  ")).toBe(true);
	});

	test("`enabled-runtime` is NOT persistence — its symlink lives in /run", () => {
		expect(parseSystemctlIsEnabled("enabled-runtime\n")).toBe(false);
	});

	test("every other systemd verdict reads as not-persistent", () => {
		for (const word of [
			"disabled",
			"static",
			"indirect",
			"generated",
			"masked",
			"linked",
			"alias",
			"transient",
			"",
			"   ",
		]) {
			expect(parseSystemctlIsEnabled(`${word}\n`)).toBe(false);
		}
	});
});

describe("getSshStatus — the enabled probe", () => {
	test("publishes `enabled` EXPLICITLY, in both directions", async () => {
		enterProd();

		const on = await getSshStatus(statusDeps({ enabled: true }));
		expect(on?.enabled).toBe(true);
		expect(Object.hasOwn(on ?? {}, "enabled")).toBe(true);

		resetMockSshState();
		const off = await getSshStatus(statusDeps({ enabled: false }));
		// Never omitted-when-false: a consumer merge preserves an absent optional,
		// so a present-only-when-true flag could be raised and never lowered.
		expect(off?.enabled).toBe(false);
		expect(Object.hasOwn(off ?? {}, "enabled")).toBe(true);
	});

	test("swallows the non-zero exit and reads the word off stdout", async () => {
		enterProd();

		// `systemctl is-enabled` exits 1 for a disabled unit and still prints it.
		const status = await getSshStatus({
			...statusDeps(),
			systemctlIsEnabled: async () => {
				throw Object.assign(new Error("exit 1"), { stdout: "disabled\n" });
			},
		});

		expect(status?.enabled).toBe(false);
	});

	test("an unreadable probe is not-persistent, never a throw", async () => {
		enterProd();

		const status = await getSshStatus({
			...statusDeps({ active: true }),
			systemctlIsEnabled: async () => {
				throw new Error("systemctl: command not found");
			},
		});

		expect(status?.enabled).toBe(false);
		expect(status?.active).toBe(true);
	});

	test("a change in `enabled` ALONE re-broadcasts", async () => {
		enterProd();
		const seen: boolean[] = [];
		const broadcast = (s: { enabled: boolean }) => {
			seen.push(s.enabled);
		};

		await getSshStatus({ ...statusDeps({ enabled: false }), broadcast });
		// Same user, same active, same password state — only the boot arming moved.
		await getSshStatus({ ...statusDeps({ enabled: true }), broadcast });
		// A repeat of the second reading must NOT re-broadcast.
		await getSshStatus({ ...statusDeps({ enabled: true }), broadcast });

		expect(seen).toEqual([false, true]);
	});
});

// ── the argv the seam replaces ───────────────────────────────────────────────

describe("the shipped argv carries no `--now`", () => {
	const SOURCE = join(import.meta.dir, "..", "modules", "system", "ssh.ts");

	/** Executable lines only, so this file's own prose may name `--now`. */
	function code(): string {
		return readFileSync(SOURCE, "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, " ")
			.split("\n")
			.filter((line) => !/^\s*(?:\/\/|\*)/.test(line))
			.join("\n");
	}

	test("the gate reads a non-trivial module (empty extraction FAILS)", () => {
		expect(code()).toContain("setSshPersistent");
		expect(code().length).toBeGreaterThan(2000);
	});

	test("the persistence runner spawns exactly `systemctl <action> ssh`", () => {
		expect(code()).toContain('await execFileP("systemctl", [action, "ssh"]);');
	});

	test("`--now` appears in NO executable line", () => {
		// Fusing the axes back together is a one-word edit away, and it is invisible
		// to every seam spy above: `enable --now` would silently start sshd, and
		// `disable --now` would kill the operator's live session.
		expect(code()).not.toContain("--now");
	});
});
