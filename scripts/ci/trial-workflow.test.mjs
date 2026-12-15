import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { YAML } from 'bun';
import { hash } from './trial-receipts.mjs';
import { generate, images, mixed } from './trial-workflow.mjs';

const source = readFileSync('.github/workflows/build-check.yml', 'utf8');
const branch = 'ci/ceraui-pr-critical-path';
const original = YAML.parse(source);
const browserSteps = [
	'Install Playwright system dependencies',
	'Resolve Playwright browser version',
	'Cache Playwright browsers',
	'Install Playwright browsers',
];

const commands = {
	ubuntu: '9177de627f462d827aa6c012f1bf1e029201176cfd9f89d7576e827385afeb34',
	microsoft: 'd4f4347ed3de9f58c86e5de0d35b7e25f73e0a68914142a21ad3bfee190e109d',
	chialab: '9cdee48abaa13482f4794442026e7f879f16d838742752e5cf77785b64198a0c',
	native: '2388b21e9c0a775ab3d11a7a1bbf0834d0d90b2e995ddb070aaa8f97a027dd86',
};

for (const [label, pin] of Object.entries(commands)) {
	test(`${label} keeps the candidate browser graph and command plan`, () => {
		const native = label === 'native';
		const arm = native ? 'ubuntu' : label;
		const trial = YAML.parse(generate(source, { branch, arm, native }));
		expect(trial.on).toEqual({ push: { branches: [branch] } });
		expect(trial.permissions).toEqual({ contents: 'read' });
		expect(trial.concurrency).toEqual(original.concurrency);
		expect(Object.keys(trial.jobs)).toEqual([
			'changes',
			'setup-e2e',
			'test-e2e',
			'merge-e2e-reports',
		]);
		expect(trial.env).toEqual(original.env);
		expect(trial.jobs.changes.outputs).toEqual({
			code: 'true',
			visual: 'true',
			snapshots: '[]',
			impact: JSON.stringify(mixed),
		});
		const plumbing = Object.values(trial.jobs).map((job) =>
			job.steps.filter((s) => s.name.startsWith('Trial ')),
		);
		expect(hash(JSON.stringify(plumbing))).toBe(pin);
		for (const key of ['setup-e2e', 'test-e2e', 'merge-e2e-reports']) {
			const job = trial.jobs[key];
			const expected = structuredClone(original.jobs[key]);
			if (arm !== 'ubuntu' && key !== 'merge-e2e-reports') {
				expect(job.steps.shift().name).toBe('Trial bootstrap');
				expected.steps = expected.steps.filter((s) => !browserSteps.includes(s.name));
				const cache = expected.steps.find((s) => s.name === 'Cache Bun install');
				const replacement = job.steps.find((s) => s.name === cache.name);
				const prefix = `trial-${arm}-${images[arm].split('@sha256:')[1]}-bun-`;
				expect(replacement.with).toEqual({
					path: '~/.bun/install/cache',
					key: `${prefix}\${{ hashFiles('CeraUI/bun.lock') }}`,
					'restore-keys': prefix,
				});
				cache.with = replacement.with;
				expected.container = {
					image: images[arm],
					options: '--platform=linux/amd64 --ipc=host --init',
				};
				expected.defaults = { run: { shell: 'bash' } };
				expect(job.steps.findIndex((s) => s.name === 'Trial browser identity')).toBe(
					job.steps.findIndex((s) => s.name === 'Install dependencies') + 1,
				);
				Object.assign(expected.env, {
					TZ: 'UTC',
					LANG: 'C.UTF-8',
					LC_ALL: 'C.UTF-8',
					PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright',
				});
			}
			for (const step of expected.steps) {
				if (!native && step.run) {
					step.run = step.run.replace(
						'bun scripts/ci/run-e2e-lane.mjs',
						'GITHUB_EVENT_NAME=pull_request bun scripts/ci/run-e2e-lane.mjs',
					);
				}
			}
			job.steps = job.steps.filter((s) => !s.name.startsWith('Trial '));
			expect(job).toEqual(expected);
		}
	});
}

const cli = (...args) =>
	spawnSync(process.execPath, ['scripts/ci/trial-workflow.mjs', ...args], {
		encoding: 'utf8',
		timeout: 5000,
	});

test('CLI writes a live candidate projection without overwriting existing files', () => {
	const dir = mkdtempSync(join(tmpdir(), 'trial-cli-'));
	try {
		const path = join(dir, 'trial.yml');
		const args = ['--branch', branch, '--arm', 'ubuntu', '--output', path];
		expect(cli(...args).status).toBe(0);
		expect(cli(...args, '--native').status).toBe(1);
		expect(readFileSync(path, 'utf8')).toBe(generate(source, { branch, arm: 'ubuntu' }));
		for (const invalid of [
			['--arm', 'unknown', '--branch', branch],
			['--arm', 'ubuntu'],
			['--arm', 'ubuntu', '--branch', 'ci/*'],
			['--arm', 'ubuntu', '--branch', 'main'],
			['--arm', 'ubuntu', '--branch', branch, '--extra'],
			['--arm', 'chialab', '--branch', branch, '--native'],
		]) {
			const result = cli(...invalid, '--output', join(dir, 'bad.yml'));
			expect([result.status, result.stdout]).toEqual([1, '']);
		}
	} finally {
		rmSync(dir, { recursive: true });
	}
});

test('rejects candidate drift rather than silently changing the experiment', () => {
	for (const bad of [
		source.replace('cancel-in-progress: true', 'cancel-in-progress: false'),
		source.replace('shard: 5', 'shard: 6'),
		source.replace('test:e2e:install-deps', 'skip'),
		source.replace('contents: read', 'contents: write'),
	]) {
		expect(() => generate(bad, { arm: 'ubuntu', branch })).toThrow();
	}
	expect(() => generate(source, { arm: 'ubuntu', branch, extra: 1 })).toThrow();
});
