import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as execMod from "../helpers/exec.ts";
import killall from "../helpers/killall.ts";
import { logger } from "../helpers/logger.ts";
import { setup } from "../modules/setup.ts";

const dir = mkdtempSync(join(tmpdir(), "killall-"));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A process with this exact name that prints a line when it starts and on HUP. */
async function reloadable(name: string) {
	const path = join(dir, name);
	writeFileSync(
		path,
		"#!/bin/sh\ntrap 'echo reloaded; exit 0' HUP\necho ready\nread -r _\necho released\n",
		{ mode: 0o700 },
	);
	const proc = Bun.spawn([path], { stdin: "pipe", stdout: "pipe" });
	const reader = proc.stdout.getReader();
	let buffered = "";
	const line = async (): Promise<string> => {
		while (!buffered.includes("\n")) {
			const { done, value } = await reader.read();
			if (done) return buffered;
			buffered += new TextDecoder().decode(value);
		}
		const [first = "", ...rest] = buffered.split("\n");
		buffered = rest.join("\n");
		return first;
	};
	expect(await line()).toBe("ready");
	return {
		line,
		release: () => {
			proc.stdin.write("\n");
			proc.stdin.flush();
		},
		async [Symbol.asyncDispose]() {
			proc.kill("SIGKILL");
			await proc.exited;
		},
	};
}

test("a signal reaches the process with this exact name and no other", async () => {
	const name = `sig${process.pid}`;
	await using target = await reloadable(name);
	await using longerName = await reloadable(`${name}x`);

	await killall(["-HUP", name]);

	expect(await target.line()).toBe("reloaded");
	longerName.release();
	expect(await longerName.line()).toBe("released");
});

test("finding no process is quiet", async () => {
	using errors = spyOn(logger, "error").mockImplementation(() => logger);
	await killall(["-HUP", `none${process.pid}`]);
	expect(errors).not.toHaveBeenCalled();
});

for (const [name, failure] of [
	["a missing program", { code: "ENOENT" }],
	["a refused signal", { code: 1, stderr: "Operation not permitted" }],
] as const) {
	test(`${name} is reported`, async () => {
		using errors = spyOn(logger, "error").mockImplementation(() => logger);
		using _failing = spyOn(execMod, "execFileP").mockRejectedValue(
			Object.assign(new Error("failed"), failure),
		);
		await killall(["-HUP", "srtla_send"]);
		expect(errors).toHaveBeenCalledTimes(1);
	});
}

test("a missing custom program is reported instead of rejecting", async () => {
	using errors = spyOn(logger, "error").mockImplementation(() => logger);
	const previous = setup.killall_binary;
	setup.killall_binary = join(dir, "missing");
	try {
		await killall(["-HUP", "srtla_send"]);
	} finally {
		setup.killall_binary = previous;
	}
	expect(errors).toHaveBeenCalledTimes(1);
});
