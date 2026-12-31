import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { paraglideVitePlugin } from "@inlang/paraglide-js";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { persistPlugin } from "svelte-persistent-runes/plugins";
import { defineConfig, loadEnv } from "vite";
import { VitePWA } from "vite-plugin-pwa";

import { BUILD_BRAND } from "./brand.config.ts";
import { generateUniqueVersion, pwaConfig } from "./pwa.config.ts";
import { precompressPlugin } from "./vite.compress.ts";
import {
	compactPlainMessages,
	devOnlyI18nNamespacePlugin,
	i18nManualChunk,
	PARAGLIDE_OUTDIR,
	PARAGLIDE_PROJECT,
	PARAGLIDE_STRATEGY,
} from "./vite.i18n.ts";
import { SPA_LOCALE_OUTDIR, spaLocalePlugin } from "./vite.locale.ts";
import {
	SPA_SOURCEMAP_OUT_DIR,
	spaSourcemapRelocationPlugin,
} from "./vite.sourcemaps.ts";
import { VARIANTS_ALIAS } from "./vite.variants.ts";
import {
	buildDevicePreview,
	buildDeviceProxy,
	previewUpgradeGuard,
} from "./vite-preview-routing.ts";

export {
	applyPreviewWebSocketRoute,
	DEVICE_WS_PROXY_CONTEXT,
	resolvePreviewWebSocketRoute,
} from "./vite-preview-routing.ts";

// Get __dirname equivalent for ES modules
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The packaged SPA tree, and the NON-packaged sibling its sourcemaps are moved to.
const SPA_OUT_DIR = path.resolve(__dirname, "../../dist/public");
const SPA_MAP_DIR = path.resolve(
	__dirname,
	"../../dist",
	SPA_SOURCEMAP_OUT_DIR,
);

function buildDeviceServer(env: Record<string, string>) {
	const proxy = buildDeviceProxy(env, false);
	if (!env.VITE_DEVICE_HOST) return { proxy };
	return {
		host: "0.0.0.0",
		hmr: {
			protocol: "ws",
			host: "localhost",
			port: 24678,
			clientPort: 24678,
		},
		proxy,
	};
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
	// Power-user device-proxy env (VITE_DEVICE_*). Read from the frontend app
	// dir to match .env.local.example; also picks up shell-exported VITE_* vars.
	const deviceEnv = loadEnv(mode, __dirname, "VITE_");
	const deviceServer = buildDeviceServer(deviceEnv);
	const devicePreview = buildDevicePreview(
		deviceEnv,
		process.env.CI === "true",
	);
	// One build identity for the page and its backend: the package build derives
	// CERAUI_BUILD_ID from its source and stamps it beside this bundle, and dev
	// and the e2e stack pass one to both processes. Without it a build stays unique.
	const VERSION =
		loadEnv(mode, path.resolve(__dirname, "../.."), "CERAUI_BUILD_ID")
			.CERAUI_BUILD_ID || generateUniqueVersion();

	return {
		// Load .env from monorepo root for unified configuration
		envDir: path.resolve(__dirname, "../.."),
		plugins: [
			previewUpgradeGuard(),
			// `cleanOutdir: false` because `bun run generate:i18n` is the
			// authoritative compile and runs first in every script chain; a plugin
			// instance that wiped the outdir could race the federation build.
			paraglideVitePlugin({
				project: PARAGLIDE_PROJECT,
				outdir: mode === "production" ? SPA_LOCALE_OUTDIR : PARAGLIDE_OUTDIR,
				outputStructure:
					mode === "production" ? "locale-modules" : "message-modules",
				cleanOutdir: false,
				strategy: [...PARAGLIDE_STRATEGY],
			}),
			devOnlyI18nNamespacePlugin(mode === "production"),
			...(mode === "production"
				? [spaLocalePlugin(), compactPlainMessages()]
				: []),
			persistPlugin(),
			tailwindcss(),
			svelte({
				compilerOptions: {
					hmr: mode !== "production",
					// Enhanced debugging options for Svelte 5
					dev: mode !== "production",
				},
				inspector: {
					showToggleButton: "always",
					toggleButtonPos: "bottom-right",
					// Enhanced inspector settings for better debugging
					holdMode: true,
				},
			}),
			VitePWA(pwaConfig),
			spaSourcemapRelocationPlugin({
				outDir: SPA_OUT_DIR,
				mapDir: SPA_MAP_DIR,
				enabled: mode === "production",
			}),
			precompressPlugin({
				outDir: SPA_OUT_DIR,
				enabled: mode === "production",
			}),
		],
		define: {
			__DEVICE_AUDIO_DELAY__: "true",
			__DEVICE_LIVE_PROGRAM__: "true",
			__APP_VERSION__: JSON.stringify(VERSION),
			__BRAND_CONFIG__: JSON.stringify({
				siteName: BUILD_BRAND.siteName,
				description: BUILD_BRAND.description,
				deviceName: BUILD_BRAND.deviceName,
			}),
		},
		publicDir: "./src/assets",
		build: {
			// Build frontend to root dist/public/ folder using absolute path
			outDir: SPA_OUT_DIR,
			emptyOutDir: true,
			// Production maps are `hidden` (emitted, no sourceMappingURL comment) and
			// relocated out of the packaged tree by the plugin above; dev stays inline.
			sourcemap: mode === "production" ? "hidden" : "inline",
			// Bundle splitting optimization to reduce main chunk size
			rollupOptions: {
				output: {
					manualChunks: (id) => {
						// A Japanese boot still needs the plural formatter ready for
						// a later switch. Keep it in the always-loaded core library.
						if (id === `${SPA_LOCALE_OUTDIR}/registry.js`) return "vendor-core";
						if (id.startsWith(`${SPA_LOCALE_OUTDIR}/`)) return null;
						// i18n first: the workspace package resolves to a real path
						// OUTSIDE node_modules, so it would never reach the vendor
						// branch below.
						const i18nChunk = i18nManualChunk(id);
						if (i18nChunk !== undefined) {
							return i18nChunk;
						}

						if (id.endsWith("/packages/rpc/src/schemas/logs.schema.ts")) {
							return "device-log-contract";
						}

						// Vendor chunks for external dependencies
						if (id.includes("node_modules")) {
							// Only the lazy Raw logs list uses the virtualizer; matching "svelte" below would put it on the initial route.
							if (
								/\/node_modules\/@tanstack\/(?:svelte-virtual|virtual-core)\//.test(
									id,
								)
							) {
								return "raw-logs-virtualizer";
							}

							// On-demand animation and QR code libraries must stay off the initial route.
							if (/\/node_modules\/(?:gsap|qrcode|dijkstrajs)\//.test(id)) {
								return null;
							}

							// Core Svelte framework (largest)
							if (
								id.includes("svelte") ||
								id.includes("@internationalized/date")
							) {
								return "vendor-core";
							}

							// UI component libraries
							if (
								id.includes("bits-ui") ||
								id.includes("svelte-sonner") ||
								id.includes("vaul-svelte") ||
								id.includes("mode-watcher")
							) {
								return "vendor-ui";
							}

							// Utility libraries
							if (
								id.includes("clsx") ||
								id.includes("tailwind-merge") ||
								id.includes("tailwind-variants") ||
								id.includes("svelte-persistent-runes")
							) {
								return "vendor-utils";
							}

							// Image and file processing
							if (
								id.includes("html-to-image") ||
								id.includes("@zip.js/zip.js")
							) {
								return "vendor-media";
							}

							// Other vendor dependencies
							return "vendor-misc";
						}

						// Feature-based chunks for our code
						if (id.includes("/components/streaming/")) {
							return "streaming";
						}

						if (id.includes("/components/dev-tools/")) {
							return "devtools";
						}

						// TEMPORARILY DISABLED: Testing if this causes the "Cannot access 'ye' before initialization" error
						// if (id.includes('/components/ui/')) {
						// 	return 'ui-components';
						// }

						// Default: let Vite decide natural chunk boundaries
						return null;
					},
				},
			},
			// Vite's raw-size notice is presentation-only. The gzip initial-route,
			// largest-chunk, precache, and aggregate budgets are enforced by
			// scripts/ci/bundle-report.mjs. Re-derived 2026-11-14 from the integrated
			// build's largest emitted chunk (devtools: 1,163.55 kB, which carries the
			// Live screen and so its audio mixer):
			// ceil(1,163.55 * 1.05) = 1,222 kB, preserving 5% raw-notice headroom.
			chunkSizeWarningLimit: 1222,
		},
		resolve: {
			// Array form, not the object map: object aliases are PREFIX matches, and
			// the variants entry has to be exact (see `vite.variants.ts`).
			alias: [
				VARIANTS_ALIAS,
				{ find: "$lib", replacement: path.resolve("./src/lib") },
				{ find: "$main", replacement: path.resolve("./src/main") },
			],
		},
		// Enhanced development server configuration
		server: {
			port: 6173,
			// An explicit device enables the WebSocket proxy and remote HMR setup.
			...deviceServer,
			// Configure source map ignore list for better debugging
			sourcemapIgnoreList(sourcePath) {
				return (
					sourcePath.includes("node_modules") &&
					!sourcePath.includes("@sveltejs")
				);
			},
		},
		preview: {
			...devicePreview,
		},
		dev: { sourcemap: { css: true } },
		// Development-specific optimizations
		...(mode !== "production" && {
			// Enhanced dependency optimization for debugging
			optimizeDeps: {
				include: [
					// Pre-bundle these for consistent debugging experience
					// Add any frequently used dependencies here
				],
				exclude: [
					// Keep these as separate modules for better debugging
					"@sveltejs/vite-plugin-svelte",
				],
			},
		}),
	};
});
