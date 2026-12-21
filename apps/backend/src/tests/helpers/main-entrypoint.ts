import { readFileSync } from "node:fs";
import { parseAst } from "rolldown/parseAst";
import { transformSync } from "rolldown/utils";

/** A regular function returns the same stand-in with or without `new`. */
function ignoredImport(): unknown {
	return inert;
}

const inert: unknown = new Proxy(ignoredImport, {
	get: (_target, key) => {
		if (key === "then") return undefined;
		if (key === Symbol.toPrimitive) return () => 0;
		return inert;
	},
});

/**
 * Run the real main.ts with its imports replaced. Every executable statement is
 * kept, in order. `resolve` answers each named import; `undefined` leaves that
 * import inert. `beforeStatement` runs ahead of each top-level statement.
 */
export function executeMain(options: {
	readonly globals: Readonly<Record<string, unknown>>;
	readonly resolve: (name: string, module: string) => unknown;
	readonly beforeStatement?: () => void;
}): Promise<void> {
	const source = readFileSync(
		new URL("../../main.ts", import.meta.url),
		"utf8",
	);
	const bindings: Record<string, unknown> = {
		...options.globals,
		beforeStatement: options.beforeStatement ?? inert,
	};
	let body = "";
	for (const statement of parseAst(source, { lang: "ts" }, "main.ts").body) {
		if (statement.type !== "ImportDeclaration") {
			body += `beforeStatement();\n${source.slice(statement.start, statement.end)}\n`;
			continue;
		}
		for (const specifier of statement.specifiers) {
			const imported =
				specifier.type !== "ImportSpecifier"
					? undefined
					: specifier.imported.type === "Identifier"
						? specifier.imported.name
						: specifier.imported.value;
			bindings[specifier.local.name] =
				(imported === undefined
					? undefined
					: options.resolve(imported, statement.source.value)) ?? inert;
		}
	}
	const { code, errors } = transformSync("main.ts", body, {
		target: "esnext",
	});
	if (errors.length) throw errors[0];
	return new Function(
		...Object.keys(bindings),
		`return (async () => { ${code} })();`,
	)(...Object.values(bindings));
}
