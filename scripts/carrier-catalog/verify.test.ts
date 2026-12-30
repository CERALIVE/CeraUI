import { afterEach, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import * as Bun from 'bun';
import { verify } from './verify.ts';

const repo = resolve(import.meta.dir, '../..');
const tools = 'scripts/carrier-catalog';
const manifest = `${tools}/catalog-manifest.json`;
const ledger = `${tools}/decisions.json`;
const lock = `${tools}/sources.lock.json`;
const data = 'deployment/carriers/v1.json';
const notice = 'deployment/carriers/THIRD_PARTY_NOTICES.txt';
const scratch = new Set<string>();

afterEach(() => {
	for (const path of scratch) rmSync(path, { recursive: true, force: true });
	scratch.clear();
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), 'carrier-contract-'));
	scratch.add(root);
	mkdirSync(join(root, 'scripts/build'), { recursive: true });
	for (const name of [
		manifest,
		ledger,
		lock,
		`${tools}/prefetch.py`,
		`${tools}/requirements.lock`,
		data,
		notice,
	]) {
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true });
		copyFileSync(join(repo, name), path);
	}
	return root;
}

test('the reviewed set verifies without a cache or installed device files', async () => {
	await expect(verify(fixture())).resolves.toBeUndefined();
});

test('the monthly carrier watch runs only on schedule with at most contents read access', () => {
	const path = join(repo, '.github/workflows/carrier-catalog-watch.yml');
	const workflow = Bun.YAML.parse(readFileSync(path, 'utf8'));
	assert(workflow && typeof workflow === 'object' && 'on' in workflow);
	expect(workflow.on).toStrictEqual({ schedule: [{ cron: '17 6 1 * *' }] });
	assert('permissions' in workflow && 'jobs' in workflow);
	expect(workflow.permissions).toStrictEqual({ contents: 'read' });
	const { jobs } = workflow;
	assert(jobs && typeof jobs === 'object' && !Array.isArray(jobs));
	expect(Object.keys(jobs)).toContain('compare');
	const allowed: readonly unknown[] = [{}, { contents: 'none' }, { contents: 'read' }];
	const definitions: unknown[] = Object.values(jobs);
	for (const job of definitions) {
		assert(job && typeof job === 'object' && !Array.isArray(job));
		const effective = 'permissions' in job ? job.permissions : workflow.permissions;
		expect(allowed).toContainEqual(effective);
	}
});

for (const name of [
	'generate.py',
	'prefetch.py',
	'adapters.py',
	'selection.py',
	'requirements.lock',
	'catalog-manifest.json',
	'verify.ts',
	'verify.test.ts',
	'test_generate.py',
]) {
	test(`rejects a renamed compressed copy of ${name} in public assets`, async () => {
		const dir = join(fixture(), 'public');
		mkdirSync(dir);
		writeFileSync(join(dir, 'asset.bin'), gzipSync(readFileSync(join(repo, tools, name))));
		await expect(verify(repo, undefined, dir)).rejects.toThrow('Carrier material in frontend');
	});
}

test('detects nested maintainer fixtures without blacklisting unrelated filenames', async () => {
	const root = fixture();
	const dir = join(root, 'public');
	const nested = join(root, tools, 'fixtures/monthly');
	mkdirSync(dir);
	mkdirSync(nested, { recursive: true });
	writeFileSync(join(nested, 'sample.xml'), '<serviceproviders>fixture</serviceproviders>');
	writeFileSync(join(dir, 'catalog-manifest.json'), '{"books":["example"]}');
	await expect(verify(root, undefined, dir)).resolves.toBeUndefined();
	copyFileSync(join(nested, 'sample.xml'), join(dir, 'renamed'));
	await expect(verify(root, undefined, dir)).rejects.toThrow('Carrier material in frontend');
});

test('rejects carrier staging scripts even when served under another name', async () => {
	const dir = join(fixture(), 'public');
	mkdirSync(dir);
	copyFileSync(join(repo, 'scripts/build/stage-carriers.sh'), join(dir, 'helper'));
	await expect(verify(repo, undefined, dir)).rejects.toThrow('Carrier material in frontend');
});

for (const field of ['sha256', 'xmlSha256', 'copyrightSha256']) {
	test(`rejects pinned source bytes (${field}) without access to the raw cache`, async () => {
		const root = fixture();
		const dir = join(root, 'public');
		mkdirSync(dir);
		const raw = Buffer.from(`synthetic source ${field}`);
		const pins = JSON.parse(readFileSync(join(root, lock), 'utf8'));
		pins.sources.debian[field] = createHash('sha256').update(raw).digest('hex');
		const changed = JSON.stringify(pins);
		const hash = createHash('sha256').update(changed).digest('hex');
		writeFileSync(join(root, lock), changed);
		writeFileSync(join(root, tools, 'prefetch.py'), `LOCK_SHA256 = "${hash}"\n`);
		updateManifest(root, 'lockSha256', hash);
		await expect(verify(root, undefined, dir)).resolves.toBeUndefined();
		writeFileSync(join(dir, 'other.gz'), gzipSync(raw));
		await expect(verify(root, undefined, dir)).rejects.toThrow('Carrier material in frontend');
	});
}

for (const [label, candidate] of [
	['manifest', { catalogSha256: 'candidate', decisionsSha256: 'new' }],
	['lock', { generatorFormat: 1, noticesSha256: 'candidate', sources: {} }],
	['decision', { '26221': { state: 'held', votes: [], fingerprints: [], reasons: [] } }],
	['review', { against: 'accepted', requiresReview: ['26221'], changes: {} }],
] as const) {
	test(`rejects unpublished candidate ${label} data`, async () => {
		const dir = join(fixture(), 'public');
		mkdirSync(dir);
		writeFileSync(join(dir, 'asset'), JSON.stringify(candidate));
		await expect(verify(repo, undefined, dir)).rejects.toThrow('Carrier material in frontend');
	});
}

for (const [name, file, message] of [
	['missing license', notice, 'Missing or empty'],
	['altered license', notice, 'License notices'],
	['stale source lock', lock, 'Unreviewed source lock'],
	['stale ledger', ledger, 'Decision digest'],
	['altered index', data, 'Device rejected'],
] as const) {
	test(`rejects ${name}`, async () => {
		const root = fixture();
		const path = join(root, file);
		if (name === 'missing license') rmSync(path);
		else writeFileSync(path, readFileSync(path, 'utf8').replace(/[a-z]/, '!'));
		await expect(verify(root)).rejects.toThrow(message);
	});
}

test('rejects a changed source license even with a matching manifest hash', async () => {
	const root = fixture();
	const path = join(root, lock);
	const changed = readFileSync(path, 'utf8').replace('Apache-2.0', 'unknown');
	writeFileSync(path, changed);
	updateManifest(root, 'lockSha256', createHash('sha256').update(changed).digest('hex'));
	await expect(verify(root)).rejects.toThrow('Unreviewed source lock');
});

test('rejects duplicate manifest keys rather than accepting the last value', async () => {
	const root = fixture();
	const path = join(root, manifest);
	writeFileSync(path, `{"version":2,${readFileSync(path, 'utf8').slice(1)}`);
	await expect(verify(root)).rejects.toThrow('duplicate_member');
});

function updateManifest(root: string, field: string, hash: string) {
	const path = join(root, manifest);
	const meta = JSON.parse(readFileSync(path, 'utf8'));
	writeFileSync(path, JSON.stringify({ ...meta, [field]: hash }));
}

test('rejects a manifest for another backend', async () => {
	const root = fixture();
	updateManifest(root, 'catalogSha256', '0'.repeat(64));
	await expect(verify(root)).rejects.toThrow('Compiled digest');
});

for (const [name, change, message] of [
	['withheld example', { state: 'held' }, 'Decision coverage'],
	['missing votes', { votes: [] }, 'Unsupported example'],
	['wrong tuple', { fingerprints: ['0'.repeat(64)] }, 'Tuple fingerprint'],
] as const) {
	test(`rejects ${name} even with an updated ledger digest`, async () => {
		const root = fixture();
		const path = join(root, ledger);
		const decisions = JSON.parse(readFileSync(path, 'utf8'));
		Object.assign(decisions['26221'], change);
		const changed = JSON.stringify(decisions);
		writeFileSync(path, changed);
		const hash = createHash('sha256').update(changed).digest('hex');
		updateManifest(root, 'decisionsSha256', hash);
		await expect(verify(root)).rejects.toThrow(message);
	});
}

for (const fault of ['stale', 'executable', 'symlink', 'unexpected file', 'directory mode']) {
	test(`rejects ${fault} in an otherwise verified package`, async () => {
		const stage = fixture();
		const file = join(stage, 'usr/share/ceralive/carriers/v1.json');
		const licenses = join(stage, 'usr/share/doc/ceralive-device/carriers/THIRD_PARTY_NOTICES.txt');
		for (const [source, target] of [
			[data, file],
			[notice, licenses],
		] as const) {
			mkdirSync(dirname(target), { recursive: true });
			chmodSync(dirname(target), 0o755);
			copyFileSync(join(repo, source), target);
			chmodSync(target, 0o644);
		}
		await verify(repo, stage);
		if (fault === 'stale') writeFileSync(file, 'old');
		if (fault === 'executable') chmodSync(licenses, 0o755);
		if (fault === 'unexpected file') writeFileSync(join(dirname(file), 'raw.xml'), 'raw');
		if (fault === 'directory mode') chmodSync(dirname(file), 0o700);
		if (fault === 'symlink') {
			rmSync(file);
			symlinkSync(join(repo, data), file);
		}
		await expect(verify(repo, stage)).rejects.toThrow();
	});
}
