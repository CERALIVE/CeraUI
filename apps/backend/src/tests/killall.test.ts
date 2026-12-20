import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as execMod from "../helpers/exec.ts";
import killall from "../helpers/killall.ts";
import { logger } from "../helpers/logger.ts";

const dir = mkdtempSync(join(tmpdir(), "killall-"));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a signal reaches the running process by its exact name", async () => {
	const name = `sig${process.pid}`;
	const path = join(dir, name);
	writeFileSync(
		path,
		"#!/bin/sh\ntrap 'echo reloaded; exit 0' HUP\necho ready\nread -r _\n",
		{ mode: 0o700 },
	);
	const proc = Bun.spawn([path], { stdin: "pipe", stdout: "pipe" });
	try {
		const output = proc.stdout.getReader();
		const next = async () =>
			new TextDecoder().decode((await output.read()).value).trim();
		expect(await next()).toBe("ready");

		await killall(["-HUP", name]);

		expect(await next()).toBe("reloaded");
	} finally {
		proc.kill("SIGKILL");
		await proc.exited;
	}
});

test("nothing to signal is quiet, a missing program is reported", async () => {
	using errors = spyOn(logger, "error").mockImplementation(() => logger);
	await killall(["-HUP", `none${process.pid}`]);
	expect(errors).not.toHaveBeenCalled();

	using _missing = spyOn(execMod, "execFileP").mockRejectedValue(
		Object.assign(new Error("not found"), { code: "ENOENT" }),
	);
	await killall(["-HUP", "srtla_send"]);
	expect(errors).toHaveBeenCalledTimes(1);
});
