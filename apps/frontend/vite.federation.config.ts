import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { paraglideVitePlugin } from "@inlang/paraglide-js";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { persistPlugin } from "svelte-persistent-runes/plugins";
import { defineConfig, normalizePath } from "vite";

import { BUILD_BRAND } from "./brand.config.ts";
import {
	FEDERATION_PARAGLIDE_OUTDIR,
	federationI18nPlugin,
} from "./vite.federation-i18n.ts";
import {
	federationExcludedI18nNamespacePlugin,
	PARAGLIDE_PROJECT,
	PARAGLIDE_STRATEGY,
} from "./vite.i18n.ts";
import { PERSIST_RUNTIME_ALIAS } from "./vite.persist.ts";
import { VARIANTS_ALIAS } from "./vite.variants.ts";

// Federation lib-mode build (Task 39) — emits standalone ES-module bundles for the
// Encoder/Audio/Server config dialogs so ceralive-platform's web dashboard can load
// them via dynamic import() under a strict CSP. This is DELIBERATELY separate from
// the main SPA build (vite.config.ts → dist/public): it never touches that output,
// never runs the PWA/service-worker plugin, and never emits an index.html.
//
// Hosting/signing contract (`docs/agents/federation-producer-pipeline.md`): the bundles are
// served at https://apt.ceralive.tv/ui-bundle/<ceraui-version>/<filename>.js, so the
// build output is versioned by the CeraUI workspace version (CalVer).

// Get __dirname equivalent for ES modules
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// <ceraui-version> resolves from the workspace-root package.json (CalVer). Reading it
// at build time keeps the output path locked to the same version operators see in the
// platform's `ceraui-version` claim — no second source of truth.
const ROOT_PKG = JSON.parse(
	readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"),
) as { version: string };
const CERAUI_VERSION = ROOT_PKG.version;

const DIALOG_ENTRIES = {
	encoder: path.resolve(__dirname, "src/lib/federation/encoder-entry.ts"),
	audio: path.resolve(__dirname, "src/lib/federation/audio-entry.ts"),
	server: path.resolve(__dirname, "src/lib/federation/server-entry.ts"),
};
const STYLE_ENTRY = normalizePath(path.resolve(__dirname, "src/lib/federation/federation.css"));
// The same directories must be excluded by Tailwind and absent from the module graph.
const DEVICE_STYLE_SOURCES = [
	"../../main/LiveView.svelte",
	"../../main/layout",
	"../../main/live",
	"../../main/network",
	"../../main/settings",
	"../../main/system-logs",
	"../../main/tabs",
];
const deviceStyleRoots = DEVICE_STYLE_SOURCES.map(
	(source) => normalizePath(path.resolve(path.dirname(STYLE_ENTRY), source)),
);

// https://vitejs.dev/config/
export default defineConfig({
	// Load .env from monorepo root for unified configuration (matches the SPA build).
	envDir: path.resolve(__dirname, "../.."),
	plugins: [
		// The entire catalog is static here. Grouping functions by locale compresses
		// that graph better than per-message modules without omitting any messages.
		federationI18nPlugin(),
		federationExcludedI18nNamespacePlugin(),
		paraglideVitePlugin({
			project: PARAGLIDE_PROJECT,
			outdir: FEDERATION_PARAGLIDE_OUTDIR,
			outputStructure: "locale-modules",
			strategy: [...PARAGLIDE_STRATEGY],
		}),
		persistPlugin(),
		{
			name: "federation-style-source-boundary",
			enforce: "pre",
			load(id) {
				if (id !== STYLE_ENTRY) return;
				const exclusions = DEVICE_STYLE_SOURCES.map((source) => `@source not "${source}";`);
				return [readFileSync(STYLE_ENTRY, "utf8"), ...exclusions].join("\n");
			},
			generateBundle() {
				for (const id of this.getModuleIds()) {
					if (deviceStyleRoots.some((root) => id === root || id.startsWith(`${root}/`))) {
						this.error(`Federation imports an excluded CSS source: ${id}`);
					}
				}
			},
		},
		tailwindcss(),
		svelte({
			compilerOptions: {
				// Production lib build: no HMR, no dev instrumentation, no inspector.
				hmr: false,
				dev: false,
			},
		}),
	],
	define: {
		__DEVICE_AUDIO_DELAY__: "false",
		__APP_VERSION__: JSON.stringify(`federation-${CERAUI_VERSION}`),
		__BRAND_CONFIG__: JSON.stringify({
			siteName: BUILD_BRAND.siteName,
			description: BUILD_BRAND.description,
			deviceName: BUILD_BRAND.deviceName,
		}),
	},
	build: {
		// Versioned, isolated output — NEVER the SPA's dist/public.
		outDir: path.resolve(__dirname, `../../dist/federation/${CERAUI_VERSION}`),
		emptyOutDir: true,
		sourcemap: false,
		manifest: "federation-build.json",
		// These are final browser artifacts, not npm library inputs for rebundling.
		// Vite's ES-library default preserves whitespace for downstream tree-shaking.
		rolldownOptions: { output: { minify: true } },
		// Self-contained ES modules loadable via dynamic import() — bundle deps inline
		// (no externals) so each dialog bundle stands alone under the platform CSP.
		lib: {
			entry: DIALOG_ENTRIES,
			formats: ["es"],
			fileName: (_format, entryName) => `${entryName}.js`,
		},
	},
	resolve: {
		// Array form, not the object map: object aliases are PREFIX matches, and
		// the persist entry has to be exact (see `vite.persist.ts`).
		alias: [
			PERSIST_RUNTIME_ALIAS,
			VARIANTS_ALIAS,
			{ find: "$lib", replacement: path.resolve(__dirname, "./src/lib") },
			{ find: "$main", replacement: path.resolve(__dirname, "./src/main") },
		],
	},
});
