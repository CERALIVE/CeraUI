import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";

import { compressTextFiles, precompressPlugin } from "../../vite.compress";

const TEXT = "const value = 1;\n".repeat(200);
let outDir = "";

const write = (file: string, body: string) =>
	writeFile(path.join(outDir, file), body);
const compressedFiles = async () =>
	(await readdir(outDir, { recursive: true }))
		.filter((file) => file.endsWith(".gz"))
		.sort();

beforeEach(async () => {
	outDir = await mkdtemp(path.join(tmpdir(), "ceraui-compress-"));
	await mkdir(path.join(outDir, "assets"));
});

afterEach(async () => {
	await rm(outDir, { recursive: true, force: true });
});

it("writes a compressed copy beside every text file worth it", async () => {
	await write("index.html", TEXT);
	await write("assets/live-abc.js", TEXT);
	await write("assets/live-abc.js.map", TEXT);
	await write("assets/font-abc.woff2", TEXT);
	await write("assets/tiny-abc.js", "1;");

	await compressTextFiles(outDir);

	expect(await compressedFiles()).toEqual([
		path.join("assets", "live-abc.js.gz"),
		"index.html.gz",
	]);
	const copy = await readFile(path.join(outDir, "assets/live-abc.js.gz"));
	expect(gunzipSync(copy).toString()).toBe(TEXT);
	expect(await readFile(path.join(outDir, "index.html"), "utf8")).toBe(TEXT);
});

it.each([true, false])("runs after the bundle closes (%s)", async (enabled) => {
	await write("sw.js", TEXT);
	const { closeBundle } = precompressPlugin({ outDir, enabled });

	await closeBundle.handler();

	expect(closeBundle.order).toBe("post");
	expect(await compressedFiles()).toEqual(enabled ? ["sw.js.gz"] : []);
});
