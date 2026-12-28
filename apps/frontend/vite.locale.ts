import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePath, type Plugin } from "vite";
import { assertInjectiveModuleIds } from "../../packages/i18n/scripts/module-id.ts";
import { DEV_ONLY_NAMESPACES, PARAGLIDE_PROJECT } from "./vite.i18n.ts";

const frontend = dirname(fileURLToPath(import.meta.url));
const generated = normalizePath(resolve(PARAGLIDE_PROJECT, "../generated"));
const loader = normalizePath(join(frontend, "src/lib/i18n/load-locale.ts"));
const columns = normalizePath(join(frontend, "src/lib/i18n/locale-column.ts"));
const lazyModule = JSON.stringify(
	normalizePath(join(frontend, "src/lib/lazy-module.ts")),
);
export const SPA_LOCALE_OUTDIR = normalizePath(
	join(frontend, "node_modules/.cache/spa-locales"),
);

// Compile one column of Paraglide functions per language, in the same order
// as the lazy namespace keys. Only the namespace files carry the dotted names.
export function spaLocalePlugin(): Plugin {
	const modules = new Map<string, string>();
	const runtime = JSON.stringify(`${SPA_LOCALE_OUTDIR}/runtime.js`);
	return {
		name: "ceraui:locale-columns",
		buildStart() {
			modules.clear();
			const { keys }: { keys: string[] } = JSON.parse(
				readFileSync(`${generated}/chunk-plan.json`, "utf8"),
			);
			const { locales }: { locales: string[] } = JSON.parse(
				readFileSync(join(PARAGLIDE_PROJECT, "settings.json"), "utf8"),
			);
			const groups = new Map<string, string[]>();
			for (const key of keys) {
				const namespace = key.split(".")[0];
				if (!namespace || DEV_ONLY_NAMESPACES.includes(namespace)) continue;
				const group = groups.get(namespace) ?? [];
				group.push(key);
				groups.set(namespace, group);
			}
			const ordered = [...groups.values()].flat();
			const schema = createHash("sha256")
				.update(JSON.stringify(ordered))
				.digest("hex");
			const ids = assertInjectiveModuleIds(ordered);
			const names = ordered.map((key) => ids.get(key)).join(",");
			const asset = (id: string, name: string) => {
				const ref = this.emitFile({
					type: "chunk",
					id,
					name,
					preserveSignature: "strict",
				});
				return `import.meta.ROLLUP_FILE_URL_${ref}`;
			};
			const urls = [];
			for (const locale of locales) {
				const id = `${generated}/locale-${locale}.js`;
				urls.push(
					`${JSON.stringify(locale)}: ${asset(id, `locale-${locale}`)}`,
				);
				modules.set(
					id,
					`
					import { ${names} } from ${JSON.stringify(`${SPA_LOCALE_OUTDIR}/messages/${locale}.js`)};
					import { registerColumn } from ${JSON.stringify(columns)};
					registerColumn(${JSON.stringify(locale)}, "${schema}", [${names}]);
				`,
				);
			}
			const views = ["NetworkView", "SettingsView"].map(
				(name) =>
					`${name}: ${asset(normalizePath(join(frontend, `src/main/${name}.svelte`)), name)}`,
			);
			modules.set(
				loader,
				`
				import { lazyModule } from ${lazyModule};
				import { createLoader } from ${JSON.stringify(columns)};
				export const loadLocale = createLoader({${urls.join(",")}}, "${schema}", ${ordered.length});
				const views = {${views.join(",")}};
				export const viewImport = (name, first) => lazyModule(views[name], first);
			`,
			);
			const loaders = [...groups.keys(), ...DEV_ONLY_NAMESPACES].map(
				(name) =>
					`${JSON.stringify(name)}: lazyModule(${asset(`${generated}/namespaces/${name}.js`, name)})`,
			);
			modules.set(
				`${generated}/namespace-loaders.js`,
				`
				import { lazyModule } from ${lazyModule};
				export const LAZY_LOADERS = {${loaders.join(",")}};
			`,
			);
			modules.set(`${generated}/runtime.js`, `export * from ${runtime};`);
			let offset = 0;
			for (const [namespace, group] of groups) {
				modules.set(
					`${generated}/namespaces/${namespace}.js`,
					`
					import { getLocale, experimentalStaticLocale } from ${runtime};
					import { messageColumn } from ${JSON.stringify(columns)};
					export const messages = Object.fromEntries(${JSON.stringify(group)}.map((key, index) =>
						[key, (inputs, options = {}) => messageColumn(
							experimentalStaticLocale ?? options.locale ?? getLocale(), "${schema}", ${offset} + index
						)(inputs)]
					));
				`,
				);
				offset += group.length;
			}
		},
		resolveId(source) {
			if (modules.has(source)) return source;
		},
		load(id) {
			return modules.get(id);
		},
	};
}
