import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createProviderApnReader } from '../../apps/backend/src/modules/modems/provider-apn.ts';
import { PROVIDER_CATALOG_SHA256 } from '../../apps/backend/src/modules/modems/provider-catalog-digest.ts';
import { readStoredStateFileSync } from '../../apps/backend/src/modules/system/update-orchestrator/stored-state-file.ts';
import { parseAuthorityJson } from '../../apps/backend/src/modules/system/update-orchestrator/strict-authority-json.ts';

function digest(data: string | Uint8Array) {
	return createHash('sha256').update(data).digest('hex');
}

function record(value: unknown): Readonly<Record<string, unknown>> {
	assert(value && typeof value === 'object' && !Array.isArray(value), 'Expected an object');
	return Object.fromEntries(Object.entries(value));
}

function read(path: string) {
	const text = readStoredStateFileSync(path, 4 * 1024 * 1024);
	assert(text, `Missing or empty ${path}`);
	return text;
}

function stagedFile(path: string, expected: string) {
	const dir = dirname(path);
	const info = lstatSync(dir);
	assert(info.isDirectory() && (info.mode & 0o7777) === 0o755, 'Directory mode');
	assert.deepEqual(readdirSync(dir), [path.slice(dir.length + 1)], 'Unexpected staged files');
	assert.equal(lstatSync(path).mode & 0o7777, 0o644, 'File mode');
	assert.equal(digest(read(path)), expected, 'Stale staged payload');
}

// The cache receipt only proves that the original output was restored. Bind
// exclusions to the actual tooling, including tests and nested source fixtures.
function collectBuildInputs(dir: string, hashes: Set<string>) {
	assert(lstatSync(dir).isDirectory(), 'Expected build input directory');
	for (const item of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, item.name);
		if (item.isDirectory()) {
			collectBuildInputs(path, hashes);
		} else {
			assert(item.isFile(), 'Unexpected build input type');
			const bytes = readFileSync(path);
			if (bytes.length) hashes.add(digest(bytes));
		}
	}
}

// Unpublished revisions have different hashes. Recognize their generated
// records without consulting a maintainer's private download or candidate cache.
function carrierDocument(value: Readonly<Record<string, unknown>>) {
	if ('catalogSha256' in value && 'decisionsSha256' in value) return true;
	if ('generatorFormat' in value && 'noticesSha256' in value && 'sources' in value) return true;
	if ('against' in value && 'requiresReview' in value && 'changes' in value) return true;
	for (const [code, row] of Object.entries(value)) {
		if (!/^\d{5,6}$/.test(code) || !row || typeof row !== 'object') continue;
		if ('fingerprints' in row && 'votes' in row && 'state' in row) return true;
	}
	const rows = value.entries;
	if (!rows || typeof rows !== 'object' || !Object.hasOwn(value, 'version')) return false;
	return Object.entries(rows).some(
		([code, tuple]) => /^\d{5,6}$/.test(code) && Array.isArray(tuple) && tuple.length === 4,
	);
}

// The device serves gzip companions directly. Check the payload, even if the
// name changed or the file came from an earlier revision of the directory.
function checkPublic(dir: string, forbidden: ReadonlySet<string>, root = realpathSync(dir)) {
	assert(lstatSync(dir).isDirectory(), 'Expected frontend directory');
	const error = 'Carrier material in frontend';
	for (const item of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, item.name);
		if (item.isDirectory()) {
			assert(!['carriers', 'carrier-catalog', '.cache'].includes(item.name), error);
			checkPublic(path, forbidden, root);
			continue;
		}
		// Internal link targets are already covered by the walk.
		if (item.isSymbolicLink()) {
			assert(realpathSync(path).startsWith(`${root}/`), 'External frontend link');
			continue;
		}
		assert(item.isFile(), 'Unexpected frontend file type');
		const raw = readFileSync(path);
		const body =
			raw[0] === 0x1f && raw[1] === 0x8b
				? gunzipSync(raw, { maxOutputLength: 16 * 1024 * 1024 })
				: raw;
		assert(!forbidden.has(digest(body)), error);
		const text = body.toString().trimStart();
		if (!/^\{\s*"/.test(text)) continue;
		// Public files can be prose starting with a JSON example. Only sniff
		// complete objects here. The reviewed inputs below still parse strictly.
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch (cause) {
			if (cause instanceof SyntaxError) continue;
			throw cause;
		}
		assert(!carrierDocument(record(value)), error);
	}
}

export async function verify(root: string, stage?: string, publicDir?: string) {
	const tools = join(root, 'scripts/carrier-catalog');
	const data = join(root, 'deployment/carriers');
	const manifest = record(parseAuthorityJson(read(join(tools, 'catalog-manifest.json'))));
	assert.equal(manifest.version, 1, 'Manifest version');

	// Use the maintainer's reviewed pin without executing Python or processing upstream data.
	const lock = read(join(tools, 'sources.lock.json'));
	const pins = read(join(tools, 'prefetch.py')).match(/^LOCK_SHA256 = "[a-f0-9]{64}"$/gm);
	assert.deepEqual(pins, [`LOCK_SHA256 = "${digest(lock)}"`], 'Unreviewed source lock');
	assert.equal(manifest.lockSha256, digest(lock), 'Manifest source lock');
	const sources = record(parseAuthorityJson(lock));
	assert.equal(sources.toolsSha256, digest(read(join(tools, 'requirements.lock'))), 'Tool lock');
	const dates = Object.entries(record(sources.sources)).map(([key, source]) => [
		key,
		record(source).revisionDate,
	]);
	assert.deepEqual(manifest.revisionDates, Object.fromEntries(dates), 'Source revisions');
	const notices = digest(read(join(data, 'THIRD_PARTY_NOTICES.txt')));
	assert.equal(sources.noticesSha256, notices, 'License notices');
	assert.equal(manifest.noticesSha256, notices, 'Manifest notices');

	const bytes = Buffer.from(read(join(data, 'v1.json')));
	assert.equal(manifest.bytes, bytes.length, 'Catalog size');
	assert.equal(manifest.catalogSha256, PROVIDER_CATALOG_SHA256, 'Compiled digest');
	const lookup = await createProviderApnReader(PROVIDER_CATALOG_SHA256, async () => bytes)();
	assert(lookup, 'Device rejected catalog digest or schema');
	const entries = record(record(parseAuthorityJson(bytes.toString())).entries);
	assert.equal(manifest.examples, Object.keys(entries).length, 'Catalog count');
	assert(Object.keys(entries).length > 0, 'Empty catalog');

	const ledger = read(join(tools, 'decisions.json'));
	assert.equal(manifest.decisionsSha256, digest(ledger), 'Decision digest');
	const decisions = Object.entries(record(parseAuthorityJson(ledger)));
	assert.equal(manifest.codes, decisions.length, 'Decision count');
	const states = new Map<string, number>();
	const counts = new Map<string, number>();
	for (const [code, value] of decisions) {
		assert(/^\d{5,6}$/.test(code), 'Invalid decision code');
		const { state, sources, votes, reasons, fingerprints } = record(value);
		assert(
			typeof state === 'string' &&
				['example', 'held', 'restricted', 'conflicting', 'no-data'].includes(state),
			'Unknown decision',
		);
		states.set(state, (states.get(state) ?? 0) + 1);
		assert(Array.isArray(sources) && new Set(sources).size === sources.length, 'Decision sources');
		for (const source of sources) {
			assert(['android', 'debian', 'shill'].includes(source), 'Unknown source');
			counts.set(source, (counts.get(source) ?? 0) + 1);
		}
		assert(Array.isArray(votes) && votes.every((key) => sources.includes(key)), 'Decision votes');
		assert(Array.isArray(reasons) && reasons.every((r) => typeof r === 'string' && r), 'Reasons');
		assert.equal(state === 'example', Object.hasOwn(entries, code), 'Decision coverage');
		if (state === 'example') {
			assert(votes.length && !reasons.length, 'Unsupported example');
			const row = lookup(code);
			assert(row.kind === 'example', 'Missing example');
			const tuple: string[] = [row.apn, row.providerUsername ?? '', row.providerPassword ?? ''];
			assert.deepEqual(fingerprints, [digest(`${JSON.stringify(tuple)}\n`)], 'Tuple fingerprint');
		} else {
			assert(reasons.length, 'Unexplained omission');
		}
	}
	assert.deepEqual(manifest.states, Object.fromEntries(states), 'State totals');
	assert.equal(states.get('example'), manifest.examples, 'Missing example decision');
	const census = record(manifest.sources);
	assert.deepEqual(Object.keys(census).sort(), ['android', 'debian', 'shill'], 'Source census');
	for (const [name, total] of Object.entries(census)) {
		const { codes, rows, statuses } = record(total);
		assert.equal(codes, counts.get(name), 'Source coverage');
		let sum = 0;
		for (const count of Object.values(record(statuses))) {
			assert(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0);
			sum += count;
		}
		assert.equal(sum, rows, 'Source row total');
	}
	if (stage) {
		stagedFile(join(stage, 'usr/share/ceralive/carriers/v1.json'), PROVIDER_CATALOG_SHA256);
		stagedFile(
			join(stage, 'usr/share/doc/ceralive-device/carriers/THIRD_PARTY_NOTICES.txt'),
			notices,
		);
	}
	if (publicDir) {
		const forbidden = new Set([PROVIDER_CATALOG_SHA256, notices]);
		collectBuildInputs(tools, forbidden);
		collectBuildInputs(join(root, 'scripts/build'), forbidden);
		for (const pin of Object.values(record(sources.sources))) {
			for (const [key, hash] of Object.entries(record(pin))) {
				if (/sha256$/i.test(key) && typeof hash === 'string') forbidden.add(hash);
			}
		}
		checkPublic(publicDir, forbidden);
	}
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	assert(
		!args.length ||
			(args.length === 2 && args[0] === '--public' && args[1]) ||
			(args[0] === '--staged' &&
				args[1] &&
				(args.length === 2 || (args.length === 4 && args[2] === '--public' && args[3]))),
		'Invalid arguments',
	);
	const root = resolve(import.meta.dir, '../..');
	if (args[0] === '--public') await verify(root, undefined, args[1]);
	else await verify(root, args[1], args[3]);
	process.stdout.write('Verified offline carrier catalog, decisions and license notices\n');
}
