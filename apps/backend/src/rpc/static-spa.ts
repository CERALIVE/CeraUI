import path from "node:path";

import { logger } from "../helpers/logger.ts";

const mimeTypes: Record<string, string> = {
	".html": "text/html",
	".js": "application/javascript",
	".css": "text/css",
	".json": "application/json",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".webmanifest": "application/manifest+json",
};

const ASSETS_DIR = path.join("public", "assets") + path.sep;
const ENCODING_OFFER =
	/^(gzip|x-gzip|identity|\*)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/;

function selectEncoding(
	headers: Headers,
	hasGzip: boolean,
): "gzip" | "identity" | null {
	const offered = headers.get("accept-encoding");
	if (!offered) return "identity";

	let gzip: number | undefined;
	let wildcard: number | undefined;
	let identity: number | undefined;
	for (const item of offered.toLowerCase().split(",")) {
		const match = ENCODING_OFFER.exec(item.trim());
		if (!match) continue;
		const weight = Number(match[2] ?? 1);
		if (match[1] === "*") wildcard = weight;
		else if (match[1] === "identity") identity = weight;
		else gzip = weight;
	}
	// A named coding overrides the wildcard, even when explicitly refused.
	const quality = gzip ?? wildcard ?? 0;
	// Ranges count bytes in the plain file only.
	if (
		hasGzip &&
		!headers.has("range") &&
		quality > 0 &&
		quality >= (identity ?? 0)
	) {
		return "gzip";
	}
	return (identity ?? wildcard) === 0 ? null : "identity";
}

async function fileResponse(
	filePath: string,
	request: Headers,
): Promise<Response> {
	const compressed = Bun.file(`${filePath}.gz`);
	const hasGzip = await compressed.exists();
	const encoding = selectEncoding(request, hasGzip);
	if (!encoding) {
		return new Response(null, {
			status: 406,
			headers: { "Cache-Control": "no-store" },
		});
	}
	const hashed =
		filePath.startsWith(ASSETS_DIR) && /-[\w-]{8}\.\w+$/.test(filePath);
	const headers: Record<string, string> = {
		"Content-Type":
			mimeTypes[path.extname(filePath).toLowerCase()] ||
			"application/octet-stream",
		"Cache-Control": hashed
			? "public, max-age=31536000, immutable"
			: "no-cache",
	};
	if (hasGzip) headers.Vary = "Accept-Encoding";
	if (encoding === "gzip") {
		headers["Content-Encoding"] = "gzip";
		return new Response(compressed, { headers });
	}
	return new Response(Bun.file(filePath), { headers });
}

export async function serveStatic(
	pathname: string,
	request: Headers,
): Promise<Response | null> {
	const safePath = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, "");
	const indexPath = path.join("public", "index.html");
	const filePath =
		safePath === "/" || safePath === ""
			? indexPath
			: path.join("public", safePath);

	try {
		const file = Bun.file(filePath);
		if (!(await file.exists())) {
			if (await Bun.file(indexPath).exists()) {
				return await fileResponse(indexPath, request);
			}
			return null;
		}

		return await fileResponse(filePath, request);
	} catch (error) {
		logger.error(`Static file error: ${error}`);
		return null;
	}
}
