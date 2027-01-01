import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseAst } from 'rolldown/parseAst';
import { Visitor } from 'rolldown/utils';

const ROOT = resolve(import.meta.dir, '../..');

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Notices also borrow texts from other namespaces. Go by the shape, never by the catalog:
 * a renamed text is gone from there. Two segments are not enough outside `notifications`,
 * where `network.nft` and the like name other things.
 */
const NOTIFICATION_KEY =
	/^(?:notifications\.[A-Za-z][A-Za-z0-9]*|(?:live|network|settings)(?:\.[A-Za-z]\w*){2,})$/;

/** Tables and constants count too: notification keys need not occur in a call. */
export function notificationKeys(source: string): readonly string[] {
	const keys = new Set<string>();
	function add(text: unknown) {
		if (typeof text === 'string' && NOTIFICATION_KEY.test(text)) keys.add(text);
	}
	new Visitor({
		Literal(node) {
			add(node.value);
		},
		TemplateLiteral(node) {
			// A tagged template may hold an escape with no cooked form; its raw text still names the key.
			const text = node.quasis[0]?.value.cooked ?? node.quasis[0]?.value.raw;
			if (!node.expressions.length) add(text);
			else if (text?.startsWith('notifications.'))
				throw new Error('Notification keys must be complete literals, not templates');
		},
		BinaryExpression({ left, operator }) {
			if (operator !== '+') return;
			const text =
				left.type === 'Literal'
					? left.value
					: left.type === 'TemplateLiteral' && !left.expressions.length
						? left.quasis[0]?.value.cooked
						: null;
			if (typeof text === 'string' && text.startsWith('notifications.'))
				throw new Error('Notification keys must be complete literals, not concatenations');
		},
	}).visit(parseAst(source, { lang: 'ts' }));
	return [...keys].sort();
}

async function sourceKeys(directory: string): Promise<readonly string[]> {
	const keys = new Set<string>();
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		if (['tests', '__tests__', 'node_modules', 'mocks'].includes(entry.name)) continue;
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			for (const key of await sourceKeys(path)) keys.add(key);
		} else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
			for (const key of notificationKeys(await readFile(path, 'utf8'))) keys.add(key);
		}
	}
	return [...keys].sort();
}

export function renderCatalogMessage(pattern: string): {
	readonly inputs: Record<string, string>;
	readonly expected: string;
} {
	const inputs: Record<string, string> = {};
	const expected = pattern.replace(/\{(\w+)\}/g, (_match, name: string) => {
		const value = `__${name}__`;
		inputs[name] = value;
		return value;
	});
	return { inputs, expected };
}

/**
 * The message chunks import the app's shared chunk, whose Svelte runtime and
 * libraries expect a browser page as soon as they load.
 */
function installPage(): void {
	const { JSDOM } = createRequire(join(ROOT, 'apps/frontend/package.json'))('jsdom');
	const { window } = new JSDOM('', { url: 'http://localhost/' });
	for (const name of Object.getOwnPropertyNames(window)) {
		if (!(name in globalThis)) Reflect.set(globalThis, name, window[name]);
	}
}

/** Import only emitted JS, never source registries, sourcemaps or test setup. */
export async function checkNotificationBundle(assets: string, compare = false): Promise<number> {
	const keys = await sourceKeys(join(ROOT, 'apps/backend/src'));
	if (keys.length === 0) throw new Error('Backend notification scan found no keys');
	const settings: unknown = JSON.parse(
		await readFile(join(ROOT, 'packages/i18n/project.inlang/settings.json'), 'utf8'),
	);
	if (!isRecord(settings) || !Array.isArray(settings.locales))
		throw new Error('Missing shipped locale list');
	installPage();
	const files = await readdir(assets);
	const registries = new Map<string, Readonly<Record<string, unknown>>>();
	for (const namespace of new Set(keys.map((key) => key.slice(0, key.indexOf('.'))))) {
		const chunks = files.filter((file) => file.startsWith(`${namespace}-`) && file.endsWith('.js'));
		if (chunks.length !== 1)
			throw new Error(`Expected one built ${namespace} namespace, got ${chunks.length}`);
		for (const chunk of chunks) {
			const module: unknown = await import(pathToFileURL(join(assets, chunk)).href);
			if (!isRecord(module) || !isRecord(module.messages))
				throw new Error(`Missing message registry in ${chunk}`);
			registries.set(namespace, module.messages);
		}
	}
	let failures = 0;
	for (const locale of settings.locales) {
		if (typeof locale !== 'string') throw new Error('Invalid locale code');
		// A language is one independently loadable production asset. Exercise
		// the same registration side effect the page awaits before switching.
		const prefix = `locale-${locale}-`;
		const language = files.filter((name) => name.startsWith(prefix) && name.endsWith('.js'));
		if (language.length !== 1 || !language[0])
			throw new Error(`Expected one built ${locale} language payload, got ${language.length}`);
		await import(pathToFileURL(join(assets, language[0])).href);
		const catalog: unknown = JSON.parse(
			await readFile(join(ROOT, 'packages/i18n/messages', `${locale}.json`), 'utf8'),
		);
		if (!isRecord(catalog)) throw new Error(`Invalid ${locale} catalog`);
		let missing = 0;
		for (const key of keys) {
			const pattern = catalog[key];
			if (typeof pattern !== 'string' || pattern.length === 0)
				throw new Error(`Expected a nonempty notification pattern: ${locale} ${key}`);
			const { inputs, expected } = renderCatalogMessage(pattern);
			const translate = registries.get(key.split('.')[0] ?? '')?.[key];
			const actual: unknown =
				typeof translate === 'function' ? translate(inputs, { locale }) : undefined;
			if (actual !== expected) {
				process.stderr.write(
					`${locale}\t${key}\t${actual === undefined ? 'MISSING' : 'WRONG TEXT'}\n`,
				);
				missing += 1;
			}
		}
		failures += missing;
		process.stdout.write(
			`${locale}: ${keys.length - missing}/${keys.length} backend notification keys render correctly\n`,
		);
	}
	process.stdout.write(
		`Production notification guard: ${keys.length} keys, ${settings.locales.length} locales, ${failures} failures\n`,
	);
	if (!failures && compare) {
		await compareColumns(assets, files, settings.locales);
	}
	return failures;
}

// Only a fresh build has the original compiler output. The package cache
// check above must remain runnable without generating anything.
async function compareColumns(assets: string, files: string[], locales: unknown[]): Promise<void> {
	const i18n = join(ROOT, 'packages/i18n');
	const original = await import(pathToFileURL(join(i18n, 'src/paraglide/messages.js')).href);
	const catalog = JSON.parse(await readFile(join(i18n, 'messages/en.json'), 'utf8'));
	const keys = Object.keys(catalog).filter(
		(key) => key !== '$schema' && !key.startsWith('devtools.'),
	);
	const namespaces = new Set(keys.map((key) => key.split('.')[0]));
	const built = new Map<string, unknown>();
	for (const namespace of namespaces) {
		const file = files.find((name) => name.replace(/-[\w-]{8}\.js$/, '') === namespace);
		if (!file) throw new Error(`No production namespace for ${namespace}`);
		const chunk = await import(pathToFileURL(join(assets, file)).href);
		for (const [key, fn] of Object.entries(chunk.messages)) built.set(key, fn);
	}
	const samples = [0, 1, 2, 5, 11, 100].map(
		(count) =>
			new Proxy(
				{},
				{
					get: (_, name) => (/count/i.test(String(name)) ? count : `<${String(name)}>`),
				},
			),
	);
	for (const key of keys) {
		const render = built.get(key);
		if (typeof render !== 'function') throw new Error(`Missing built message: ${key}`);
		for (const locale of locales) {
			for (const inputs of samples) {
				if (render(inputs, { locale }) !== original[key](inputs, { locale })) {
					throw new Error(`Language column mismatch: ${key} (${locale})`);
				}
			}
		}
	}
	process.stdout.write(
		`Language columns match Paraglide: ${keys.length} keys in ${locales.length} locales\n`,
	);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const dir = args.find((arg) => arg !== '--compare-columns');
	const assets = resolve(dir ?? join(ROOT, 'dist/public/assets'));
	const failures = await checkNotificationBundle(assets, args.includes('--compare-columns'));
	process.exitCode = failures ? 1 : 0;
}
