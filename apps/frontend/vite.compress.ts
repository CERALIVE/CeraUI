import { readdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);

/** Text formats the device serves. Fonts and images are compressed already. */
const TEXT_FILE = /\.(?:css|html|js|json|svg|webmanifest)$/;

/** A smaller file fits in one packet either way. */
const MIN_BYTES = 1024;

/** Writes `<file>.gz` beside every text file; returns how many. */
export async function compressTextFiles(outDir: string): Promise<number> {
	let compressed = 0;
	for (const file of await readdir(outDir, { recursive: true })) {
		if (!TEXT_FILE.test(file)) continue;
		const target = path.join(outDir, file);
		const body = await readFile(target);
		if (body.length < MIN_BYTES) continue;
		await writeFile(`${target}.gz`, await gzipAsync(body, { level: 9 }));
		compressed++;
	}
	return compressed;
}

/**
 * Compresses the SPA once at build time, so the device does not have to do it
 * for every phone. The backend's static handler picks the copy up by name.
 *
 * gzip only: browsers offer brotli over HTTPS alone, and the device serves its
 * page over HTTP. `order: "post"` lets `vite-plugin-pwa` write `sw.js` first.
 */
export function precompressPlugin(options: {
	outDir: string;
	enabled: boolean;
}): {
	name: string;
	closeBundle: { order: "post"; handler(): Promise<void> };
} {
	return {
		name: "ceraui:precompress-spa",
		closeBundle: {
			order: "post",
			async handler(): Promise<void> {
				if (!options.enabled) return;
				const compressed = await compressTextFiles(options.outDir);
				console.info(`[ceraui] compressed ${compressed} SPA file(s)`);
			},
		},
	};
}
