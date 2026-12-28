import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { serveStatic } from "../rpc/static-spa.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";

const SCRIPT = `export const text = ${JSON.stringify("abc ".repeat(2000))};\n`;
const PAGE = `<!doctype html><title>Page</title>${"<p>row</p>".repeat(300)}`;
const COMPRESSED = gzipSync(SCRIPT);
const LONG = "public, max-age=31536000, immutable";

useScratchWorkingDirectory();

let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
	mkdirSync(path.join("public", "assets"), { recursive: true });
	const put = (name: string, body: string | Uint8Array) =>
		writeFileSync(path.join("public", name), body);
	put("index.html", PAGE);
	put("index.html.gz", gzipSync(PAGE));
	put("sw.js", SCRIPT);
	put("assets/app-AbCd1234.js", SCRIPT);
	put("assets/app-AbCd1234.js.gz", COMPRESSED);
	put("assets/tiny-AbCd1234.js", "1;");
	put("assets/settings.js", SCRIPT);
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (req) =>
			(await serveStatic(new URL(req.url).pathname, req.headers)) ??
			new Response(null, { status: 404 }),
	});
});

afterAll(() => server.stop(true));

/** What crosses the network: `decompress: false` keeps the encoded body. */
async function get(
	pathname: string,
	headers: Record<string, string> = { "accept-encoding": "gzip, deflate" },
	method = "GET",
) {
	const response = await fetch(new URL(pathname, server.url), {
		method,
		headers,
		decompress: false,
	});
	return {
		status: response.status,
		header: (name: string) => response.headers.get(name),
		body: Buffer.from(await response.arrayBuffer()),
	};
}

test("a browser that accepts gzip gets the compressed file", async () => {
	const { header, body } = await get("/assets/app-AbCd1234.js");
	expect(header("content-type")).toBe("application/javascript");
	expect(header("content-encoding")).toBe("gzip");
	expect(header("vary")).toBe("Accept-Encoding");
	expect(body.equals(COMPRESSED)).toBe(true);
});

test.each(["br, GZip;q=0.5", "x-gzip", "identity;q=0, *;q=1"])(
	"Accept-Encoding %p selects the gzip representation",
	async (acceptEncoding) => {
		const { header, body } = await get("/assets/app-AbCd1234.js", {
			"accept-encoding": acceptEncoding,
		});
		expect(header("content-encoding")).toBe("gzip");
		expect(body.equals(COMPRESSED)).toBe(true);
	},
);

test.each([
	"identity",
	"br",
	"gzip;q=0",
	"gzip; q=0.0, br",
	"gzip-custom",
	"custom-gzip, gzip;q=0",
	"*, gzip;q=0",
	"*;q=0, identity",
	"gzip;q=0.2, identity;q=1",
])("Accept-Encoding %p gets the plain file", async (acceptEncoding) => {
	const { header, body } = await get("/assets/app-AbCd1234.js", {
		"accept-encoding": acceptEncoding,
	});
	expect(header("content-encoding")).toBeNull();
	expect(header("vary")).toBe("Accept-Encoding");
	expect(body.toString()).toBe(SCRIPT);
});

test("a file without a compressed copy is served as it is", async () => {
	const { header, body } = await get("/assets/tiny-AbCd1234.js");
	expect(header("content-encoding")).toBeNull();
	expect(header("vary")).toBeNull();
	expect(body.toString()).toBe("1;");
});

test.each([
	["/assets/app-AbCd1234.js", "*;q=0", false],
	["/assets/tiny-AbCd1234.js", "gzip, identity;q=0", false],
	["/assets/app-AbCd1234.js", "gzip, identity;q=0", true],
] as const)(
	"refuses %s for %s (range: %s) when no representation is acceptable",
	async (pathname, offer, range) => {
		const { status, header, body } = await get(pathname, {
			"accept-encoding": offer,
			...(range ? { range: "bytes=0-9" } : {}),
		});
		expect(status).toBe(406);
		expect(header("cache-control")).toBe("no-store");
		expect(body).toHaveLength(0);
	},
);

test("a stable asset name revalidates after an update", async () => {
	const { header, body } = await get("/assets/settings.js");
	expect(body.toString()).toBe(SCRIPT);
	expect(header("cache-control")).toBe("no-cache");
});

test("only a file with a content hash is kept without asking again", async () => {
	for (const pathname of ["app-AbCd1234.js", "tiny-AbCd1234.js"]) {
		const { header } = await get(`/assets/${pathname}`);
		expect(header("cache-control")).toBe(LONG);
	}
	// The last one no longer exists, so the page answers under its name.
	for (const pathname of ["/", "/sw.js", "/network", "/assets/old-1234.js"]) {
		const { header } = await get(pathname);
		expect(header("cache-control")).toBe("no-cache");
	}
});

test("a byte range is cut from the plain file", async () => {
	const { status, header, body } = await get("/assets/app-AbCd1234.js", {
		"accept-encoding": "gzip",
		range: "bytes=0-9",
	});
	expect(status).toBe(206);
	expect(header("content-encoding")).toBeNull();
	expect(header("content-range")).toBe(`bytes 0-9/${SCRIPT.length}`);
	expect(body.toString()).toBe(SCRIPT.slice(0, 10));
});

test("a HEAD request names the compressed length", async () => {
	const { header, body } = await get("/", undefined, "HEAD");
	expect(header("content-type")).toBe("text/html");
	expect(header("content-encoding")).toBe("gzip");
	expect(header("content-length")).toBe(String(gzipSync(PAGE).length));
	expect(body).toHaveLength(0);
});
