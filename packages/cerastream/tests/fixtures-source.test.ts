import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../fixtures/ipc/manifest.json';
import source from '../fixtures/SOURCE.json';
import { selectPath, sourceSchema } from '../scripts/sync-fixtures.js';

test('only main commits with a fixture tree are eligible, preferring Rust', () => {
	const tree = '040000 tree abc\tipc\n';
	expect(selectPath(true, tree, tree)).toBe('crates/cerastream-ipc/tests/fixtures/ipc');
	expect(selectPath(true, '', tree)).toBe('bindings/typescript/fixtures/ipc');
	expect(() => selectPath(true, '', '')).toThrow('No IPC fixture tree');
	expect(() => selectPath(false, tree, tree)).toThrow('not on cerastream main');
});
test('fixture source pins an exact producer revision and allowed path', () => {
	expect(source).toEqual(sourceSchema.parse(source));
	for (const invalid of [
		{ commit: 'main' },
		{ commit: 'a'.repeat(39) },
		{ path: '../ipc' },
		{ repository: 'fork/cerastream' },
	]) {
		expect(sourceSchema.safeParse({ ...source, ...invalid }).success).toBe(false);
	}
});
test('manifest contains every IPC JSON fixture exactly once', () => {
	const files = readdirSync(join(import.meta.dir, '../fixtures/ipc')).filter(
		(name) => name.endsWith('.json') && name !== 'manifest.json',
	);
	expect(manifest.fixtures.map((f) => f.file).sort()).toEqual(files.sort());
});
