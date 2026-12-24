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

function acceptsGzip(headers: Headers): boolean {
	// A byte range counts in the plain file.
	if (headers.has("range")) return false;
	return /\bgzip\b(?!\s*;\s*q=0(?:\.0*)?\s*(?:,|$))/i.test(
		headers.get("accept-encoding") ?? "",
	);
}

async function fileResponse(
	filePath: string,
	request: Headers,
): Promise<Response> {
	const headers: Record<string, string> = {
		"Content-Type":
			mimeTypes[path.extname(filePath).toLowerCase()] ||
			"application/octet-stream",
		// The build puts a content hash in every name under assets/. All other
		// files keep their name across versions.
		"Cache-Control": filePath.startsWith(ASSETS_DIR)
			? "public, max-age=31536000, immutable"
			: "no-cache",
	};
	// Written by the frontend build beside every text file worth it.
	const compressed = Bun.file(`${filePath}.gz`);
	if (await compressed.exists()) {
		headers.Vary = "Accept-Encoding";
		if (acceptsGzip(request)) {
			headers["Content-Encoding"] = "gzip";
			return new Response(compressed, { headers });
		}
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
