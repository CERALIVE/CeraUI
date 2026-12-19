import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseAst } from 'rolldown/parseAst';
import { Visitor } from 'rolldown/utils';

export type NativePattern = {
	readonly file: string;
	readonly owner: string;
	readonly pattern: string;
	readonly flags: string;
	readonly matcher: RegExp;
};
export type DynamicPattern = {
	readonly file: string;
	readonly parameter: string;
	readonly instantiate: (value: string) => RegExp;
};

type NativeSource = { readonly text: string; readonly ast: ReturnType<typeof parseAst> };

async function nativeSources(): Promise<ReadonlyMap<string, NativeSource>> {
	const pending = ['guest-preflight.ts', 'first-ap.ts', 'hybrid-upgrade.ts', 'bootstrap.ts'];
	const result = new Map<string, NativeSource>();
	while (pending.length) {
		const file = pending.shift();
		if (!file || result.has(file)) continue;
		const text = await readFile(resolve(import.meta.dir, file), 'utf8');
		const ast = parseAst(text, { lang: 'ts' }, file);
		result.set(file, { text, ast });
		const follow = (value: unknown) => {
			if (typeof value === 'string' && value.startsWith('./') && value.endsWith('.ts'))
				pending.push(value.slice(2));
		};
		new Visitor({
			ImportDeclaration: (node) => follow(node.source.value),
			ImportExpression: (node) => {
				if (node.source.type === 'Literal') follow(node.source.value);
			},
		}).visit(ast);
	}
	return result;
}

/** Replay the actual frozen literal matchers; receipt contents are never evaluated. */
export async function nativePatterns(): Promise<readonly NativePattern[]> {
	const patterns: NativePattern[] = [];
	for (const [file, { ast }] of await nativeSources()) {
		const owners = ['entrypoint'];
		new Visitor({
			FunctionDeclaration: (node) => {
				owners.push(node.id?.name ?? owners.at(-1) ?? '');
			},
			'FunctionDeclaration:exit': () => {
				owners.pop();
			},
			Literal: (node) => {
				if (!('regex' in node)) return;
				const { pattern, flags } = node.regex;
				patterns.push({
					file,
					owner: owners.at(-1) ?? '',
					pattern,
					flags,
					matcher: new RegExp(pattern, flags),
				});
			},
		}).visit(ast);
	}
	return patterns;
}

/** The two dynamic constructors use one reviewed data substitution, not code evaluation. */
export async function dynamicPatterns(): Promise<readonly DynamicPattern[]> {
	const result: DynamicPattern[] = [];
	for (const [file, { text, ast }] of await nativeSources()) {
		new Visitor({
			NewExpression: (node) => {
				if (node.callee.type !== 'Identifier' || node.callee.name !== 'RegExp') return;
				const argument = node.arguments[0];
				if (argument?.type !== 'TemplateLiteral' || argument.expressions.length !== 1)
					throw new Error(`Unreviewed dynamic native matcher in ${file}`);
				const [expression] = argument.expressions;
				const [head, tail] = argument.quasis.map((part) => part.value.cooked);
				if (!expression || head == null || tail == null) throw new Error('Missing template span');
				result.push({
					file,
					parameter: text.slice(expression.start, expression.end),
					instantiate: (value) => new RegExp(`${head}${value}${tail}`),
				});
			},
		}).visit(ast);
	}
	return result;
}
