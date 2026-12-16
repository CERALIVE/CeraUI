import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const current = 'crates/cerastream-ipc/tests/fixtures/ipc';
const legacy = 'bindings/typescript/fixtures/ipc';
const commitId = z.string().regex(/^[0-9a-f]{40}$/);
export const sourceSchema = z.strictObject({
	repository: z.literal('CERALIVE/cerastream'),
	commit: commitId,
	path: z.enum([current, legacy]),
});

export function selectPath(ancestor: boolean, modernTree: string, legacyTree: string) {
	if (!ancestor) throw new Error('Commit is not on cerastream main');
	if (modernTree.trim()) return current;
	if (legacyTree.trim()) return legacy;
	throw new Error('No IPC fixture tree at this commit');
}

if (import.meta.main) {
	const commit = commitId.parse(Bun.argv[2]);
	const cwd = mkdtempSync(join(tmpdir(), 'cerastream-sync-'));
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(['git', ...args], {
			cwd,
			env: { ...process.env, GIT_MASTER: '1', GIT_TERMINAL_PROMPT: '0' },
			timeout: 120000,
		});
		if (!result.success) throw new Error(`git ${args[0]} failed: ${result.stderr.toString()}`);
		return result.stdout.toString();
	};
	try {
		git('init');
		git('remote', 'add', 'origin', 'https://github.com/CERALIVE/cerastream');
		git('config', 'remote.origin.promisor', 'true');
		git('fetch', '--filter=blob:none', 'https://github.com/CERALIVE/cerastream', 'main');
		const ancestor = Bun.spawnSync(['git', 'merge-base', '--is-ancestor', commit, 'FETCH_HEAD'], {
			cwd,
			env: { ...process.env, GIT_MASTER: '1' },
			timeout: 30000,
		});
		const tree = (path: string) => git('ls-tree', commit, '--', path);
		const modern = ancestor.success ? tree(current) : '';
		const path = selectPath(
			ancestor.success,
			modern,
			ancestor.success && !modern ? tree(legacy) : '',
		);
		git('restore', '--source', commit, '--', path);
		const src = join(cwd, path);
		const fixtures = join(import.meta.dir, '../fixtures');
		const dest = join(fixtures, 'ipc');
		const corpus = (dir: string) => readdirSync(dir).filter((name) => name !== 'README.md');
		const files = corpus(src);
		if (!files.includes('manifest.json')) throw new Error('Missing IPC manifest');
		for (const file of corpus(dest)) rmSync(join(dest, file), { recursive: true });
		for (const file of files) cpSync(join(src, file), join(dest, file), { recursive: true });
		const source = sourceSchema.parse({
			repository: 'CERALIVE/cerastream',
			commit,
			path,
		});
		await Bun.write(join(fixtures, 'SOURCE.json'), `${JSON.stringify(source, null, '\t')}\n`);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}
