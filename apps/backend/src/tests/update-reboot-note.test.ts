import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";

import * as configLoader from "../helpers/config-loader.ts";
import { logger } from "../helpers/logger.ts";
import {
	dropUpdateReboot,
	noteUpdateReboot,
	takeUpdateReboot,
	UPDATE_REBOOT_FILE,
	UPDATE_REBOOT_WINDOW_MS,
} from "../modules/system/update-reboot-note.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";

const noted = () => existsSync(UPDATE_REBOOT_FILE);
useScratchWorkingDirectory();

beforeEach(() => {
	jest.useFakeTimers();
	dropUpdateReboot();
});
afterEach(() => {
	dropUpdateReboot();
	jest.useRealTimers();
});

test("the boot that follows is told once", () => {
	writeFileSync(UPDATE_REBOOT_FILE, "the-boot-before");
	expect(takeUpdateReboot()).toBe(true);
	expect(takeUpdateReboot()).toBe(false);
});

test("a restart of the service alone keeps the note, for five minutes", () => {
	noteUpdateReboot();
	expect(takeUpdateReboot()).toBe(false);
	expect(noted()).toBe(true);
	jest.advanceTimersByTime(UPDATE_REBOOT_WINDOW_MS);
	expect(noted()).toBe(false);
});

test("a box still running after five minutes did not restart", () => {
	expect(UPDATE_REBOOT_WINDOW_MS).toBe(300_000);
	noteUpdateReboot();
	jest.advanceTimersByTime(UPDATE_REBOOT_WINDOW_MS - 1);
	expect(noted()).toBe(true);
	jest.advanceTimersByTime(1);
	expect(noted()).toBe(false);
});

test("a second request is not cut short by the first one's timer", () => {
	noteUpdateReboot();
	jest.advanceTimersByTime(UPDATE_REBOOT_WINDOW_MS - 1);
	noteUpdateReboot();
	jest.advanceTimersByTime(UPDATE_REBOOT_WINDOW_MS - 1);
	expect(noted()).toBe(true);
	jest.advanceTimersByTime(1);
	expect(noted()).toBe(false);
});

test("a note that cannot be read is reported and counts as an ordinary boot", () => {
	mkdirSync(UPDATE_REBOOT_FILE);
	const warn = spyOn(logger, "warn");
	try {
		expect(takeUpdateReboot()).toBe(false);
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		warn.mockRestore();
		rmdirSync(UPDATE_REBOOT_FILE);
	}
});

test("a note that cannot be saved is reported and never throws", () => {
	const write = spyOn(configLoader, "writeFileAtomicSync").mockImplementation(
		() => {
			throw new Error("no space left on device");
		},
	);
	const warn = spyOn(logger, "warn");
	try {
		expect(noteUpdateReboot).not.toThrow();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(noted()).toBe(false);
	} finally {
		write.mockRestore();
		warn.mockRestore();
	}
});
