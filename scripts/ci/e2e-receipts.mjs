/**
 * JSON v1, from repo root. list desktop|mobile|a11y OUTPUT runs only in a
 * CERAUI_E2E_ISOLATED=1 seeded CI tree. Census: {version,run,project,tests,
 * censusDigest}; tests sorted by id, each {project,file,titles,id,repeatEachIndex,
 * expectedStatus}. Capture identity at discovery, never from a terminal status.
 * verify DIR EXPECTED.json uses GITHUB_SHA, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT
 * and checkout hashes. Supply a separate pre-execution artifact outside DIR:
 * {desktop,mobile,a11y,plans}. First three are unsharded list outputs. plans
 * maps each "<project>-<shard>" to {planDigest,passes:[{name,assigned:[id]}]}
 * from the independent planner, including accessibility first on desktop-1.
 * DIR/<project>-<shard>/lane.json extends the full census with shard, opaque
 * project planDigest, a11y census (desktop 1 only), passes in execution order:
 * {name,assigned:[id],blobDigest,status,results}. Use the planner's IDs or a
 * native shard list before execution, never results. Blob: <project>-<shard>-<name>.zip.
 * DIR/merged.json: {version,run,status,results} from Playwright merge-reports.
 * Its v1 rows carry test.outcome() and every TestResult callback. Do not
 * reconstruct outcomes from blob statuses. Verification needs unzip.
 * Both results arrays: identity plus outcome and attempts in retry order:
 * {retry,started:true,ended:true,status,reason}. Set flags only on real events;
 * reason is null except for a runtime skip with a worker and skip annotation.
 * The v1 expectedStatus is the onBegin snapshot. Runtime expectations come
 * from the same onTestEnd events Playwright replays. A null skip reason can
 * be a bare worker modifier or a workerless deferral, never inferred
 * without the worker index and annotations. Await list(scope, output).
 * writeReceipt is exclusive, including on failure. Keep diagnostics outside DIR.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const projects = new Map([
	['desktop', 5],
	['mobile', 3],
]);
const hash = (data) => createHash('sha256').update(data).digest('hex');
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const nonempty = (values) =>
	assert(Array.isArray(values) && values.length > 0, 'empty or invalid list');
const same = (actual, expected, label) =>
	assert(isDeepStrictEqual(actual, expected), `mismatch: ${label}`);
// Plans and blob events carry project-local IDs. Resolve those wire references
// only after checking the project census for both kinds of ambiguity.
const wire = (project, id) => JSON.stringify([project, id]);
const natural = ({ project, file, titles, repeatEachIndex }) => [
	project,
	file,
	titles,
	repeatEachIndex,
];
const key = (test) => JSON.stringify([...natural(test), test.id]);
const sorted = (rows) => rows.toSorted((a, b) => (a.id < b.id ? -1 : 1));

export function writeReceipt(path, data) {
	writeFileSync(path, JSON.stringify(data), { flag: 'wx' });
}

export function runIdentity() {
	const { GITHUB_SHA: sha, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = process.env;
	assert.match(sha, /^[0-9a-f]{40}$/u);
	assert.match(runId, /^[1-9]\d*$/u);
	assert.match(attempt, /^[1-9]\d*$/u);
	return {
		sha,
		runId,
		attempt,
		lockDigest: hash(readFileSync('bun.lock')),
		configDigest: hash(readFileSync('apps/frontend/playwright.config.ts')),
	};
}

export function identity(test, root) {
	const [_, project, , ...titles] = test.titlePath();
	// At onBegin blob replay has declaration annotations but not terminal status.
	const declared = declaration(test);
	return {
		project,
		file: relative(root, test.location.file),
		titles,
		id: test.id,
		repeatEachIndex: test.repeatEachIndex,
		expectedStatus: declared,
	};
}

export function census(run, project, rows) {
	assert(projects.has(project), 'invalid project');
	nonempty(rows);
	const ids = new Set();
	const paths = new Set();
	const tests = sorted(
		rows.map(({ project: owner, file, titles, id, repeatEachIndex, expectedStatus }) => {
			assert.equal(owner, project);
			assert.match(file, /^apps\/frontend\/tests\/e2e\/[^\\]+\.spec\.ts$/u);
			assert(!file.includes('\0') && posix.normalize(file) === file, 'invalid spec path');
			nonempty(titles);
			assert(titles.every(text) && text(id), 'missing title or id');
			assert(Number.isSafeInteger(repeatEachIndex) && repeatEachIndex >= 0, 'bad repeat');
			assert(['passed', 'failed', 'skipped'].includes(expectedStatus), 'invalid expectation');
			const test = { project, file, titles, id, repeatEachIndex, expectedStatus };
			const path = JSON.stringify(natural(test));
			const ref = wire(project, id);
			assert(!ids.has(ref) && !paths.has(path), `ambiguous test ${id}`);
			ids.add(ref);
			paths.add(path);
			return test;
		}),
	);
	return { version: 1, run, project, tests, censusDigest: hash(JSON.stringify(tests)) };
}

// Only a list reporter. No scheduling or execution hooks.
export default class CensusReporter {
	onBegin(_config, suite) {
		writeReceipt(
			process.env.CERAUI_LIST_FILE,
			suite.allTests().map((t) => identity(t, resolve('../..'))),
		);
	}
}

export async function list(projectOrScope, output) {
	assert.equal(process.env.CI, 'true');
	assert.equal(process.env.CERAUI_E2E_ISOLATED, '1');
	for (const file of [
		'apps/backend/config.json',
		'apps/backend/auth_tokens.json',
		'apps/backend/.e2e-auth-token',
		'packages/i18n/generated/eager.js',
	]) {
		assert(lstatSync(file).size > 0, `missing seed: ${file}`);
	}
	const run = runIdentity();
	const access = projectOrScope === 'a11y';
	const project = access ? 'desktop' : projectOrScope;
	assert(projects.has(project), 'invalid project');
	const raw = resolve(`${output}.list.json`);
	assert(!existsSync(raw), 'stale list');
	const filters = access
		? ['a11y.spec.ts']
		: ['--grep-invert', '@visual|@a11y|@gallery|@premigration-upgrade'];
	const child = spawn(
		'node',
		[
			'node_modules/@playwright/test/cli.js',
			'test',
			'--grep-invert',
			'@gallery',
			...filters,
			`--project=${project}`,
			'--list',
			`--reporter=${import.meta.filename}`,
		],
		{
			cwd: 'apps/frontend',
			env: { ...process.env, CERAUI_LIST_FILE: raw },
			stdio: 'inherit',
			detached: true,
		},
	);
	// Signal the entire private group, then reap the loader before removing its file.
	let cancelled;
	function signalGroup(signal) {
		try {
			return process.kill(-child.pid, signal);
		} catch (error) {
			if (error.code !== 'ESRCH') throw error;
			return false;
		}
	}
	function stop(reason) {
		cancelled = reason;
		if (child.pid) signalGroup('SIGKILL');
	}
	const interrupt = () => stop('SIGINT');
	const terminate = () => stop('SIGTERM');
	process.on('SIGINT', interrupt);
	process.on('SIGTERM', terminate);
	const timer = setTimeout(() => stop('timeout'), 120000);
	try {
		const [code] = await once(child, 'close');
		if (cancelled) {
			// close reaps only the loader. Its descendants can exit later.
			const deadline = performance.now() + 5000;
			while (signalGroup(0)) {
				assert(performance.now() < deadline, 'Playwright list group did not exit');
				await new Promise((done) => setTimeout(done, 10));
			}
			assert.fail(`Playwright list cancelled: ${cancelled}`);
		}
		assert.equal(code, 0, 'Playwright list failed');
		const data = census(run, project, json(raw));
		writeReceipt(output, data);
		return data;
	} catch (error) {
		rmSync(raw, { force: true });
		throw error;
	} finally {
		clearTimeout(timer);
		process.off('SIGINT', interrupt);
		process.off('SIGTERM', terminate);
	}
}

function checkExecution(row, expected) {
	const { attempts, outcome, ...test } = row;
	same(test, expected, `identity ${test.id}`);
	nonempty(attempts);
	for (const [index, a] of attempts.entries()) {
		assert.equal(a.retry, index, `retry mismatch ${test.id}`);
		assert.equal(a.started, true, `missing start ${test.id} retry ${index}`);
		assert.equal(a.ended, true, `missing end ${test.id} retry ${index}`);
		assert(
			['passed', 'failed', 'timedOut', 'skipped'].includes(a.status),
			`invalid attempt ${test.id} retry ${index}`,
		);
		if (a.status === 'skipped') {
			if (test.expectedStatus === 'skipped') {
				assert.equal(a.reason, null, `static skip reason mismatch ${test.id}`);
			} else if (a.reason !== null) {
				assert(text(a.reason), `unexplained runtime skip ${test.id}`);
			}
			continue;
		}
		assert.equal(a.reason, null, `invalid reason ${test.id} retry ${index}`);
		assert.notEqual(test.expectedStatus, 'skipped', `status mismatch ${test.id}`);
	}
}

// The merged reporter supplies the verdict. Require a witness for it, not
// a particular order of successes, retries and worker-backed skips.
function acceptMerged({ id, expectedStatus, outcome, attempts }, stats, records) {
	const executed = attempts.filter((a) => a.status !== 'skipped');
	const last = attempts.at(-1);
	assert(['expected', 'flaky', 'skipped'].includes(outcome), `outcome mismatch ${id}`);
	if (outcome === 'skipped') {
		assert.equal(executed.length, 0, `skip after retry ${id}`);
		if (expectedStatus === 'skipped') stats.staticSkips.push(id);
	} else {
		assert(executed.length, `skip outcome mismatch ${id}`);
		const terminal = executed.at(-1);
		const runtime = records[terminal.retry].expectedStatus;
		assert.equal(terminal.status, runtime, `status mismatch ${id}`);
		const contrary = executed.some((a) => a.status !== runtime);
		if (outcome === 'expected')
			assert(!contrary && !records.at(-1).runtimeSkip, `unrecorded flaky outcome ${id}`);
		else assert(contrary || records.at(-1).runtimeSkip, `outcome mismatch ${id}`);
		if (runtime === 'failed') stats.expectedFailures.push(id);
	}
	if (records.at(-1).runtimeSkip) stats.runtimeSkips.push({ id, reason: last.reason });
	stats.retries += attempts.length - 1;
}

export function blobDigest(path) {
	const info = lstatSync(path);
	assert(info.isFile(), `invalid blob ${path}`);
	assert(info.size > 0, `invalid blob: empty blob ${path}`);
	return hash(readFileSync(path));
}

// Read the pinned Playwright blob stream without extracting attachments or
// trusting a merged reporter to attribute a test to a particular archive.
function checkBlob(path, rows, records) {
	const options = { timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 * 1024 };
	const archive = resolve(path);
	// The integrity pass is silent. Never buffer attachment contents here.
	const valid = spawnSync('unzip', ['-tqq', archive], { ...options, maxBuffer: 1024 });
	assert.equal(valid.status, 0, `fake or corrupt blob ZIP: ${path}`);
	const stream = spawnSync('unzip', ['-p', archive, 'report.jsonl'], options);
	assert.equal(stream.status, 0, `missing blob report.jsonl: ${path}`);
	const events = stream.stdout
		.toString()
		.trimEnd()
		.split('\n')
		.map((line) => JSON.parse(line))
		.filter((e) => !['onAttach', 'onStdIO'].includes(e.method));
	same(
		events.slice(0, 4).map((e) => e.method),
		['onBlobReportMetadata', 'onConfigure', 'onProject', 'onBegin'],
		`${path} Playwright blob header`,
	);
	assert.equal(events[0].params.version, 2, `${path} blob version`);
	assert.equal(events.at(-1).method, 'onEnd', `${path} missing onEnd`);
	assert.equal(events.at(-1).params.result.status, 'passed', `${path} blob status`);
	const { name, suites } = events[2].params.project;
	const expected = rows.map(({ attempts, outcome, ...test }) => test);
	const byIdentity = new Map(rows.map((row) => [key(row), row]));
	const tests = [];
	const serial = new Map();
	const enclosing = new Map();
	function visit(suite, parents, titles) {
		const ancestors = [...parents, suite];
		for (const entry of suite.entries) {
			const nested = [...titles, entry.title];
			if (entry.entries) visit(entry, ancestors, entry.title === '' ? titles : nested);
			else {
				const test = {
					project: name,
					file: `apps/frontend/tests/e2e/${entry.location.file}`,
					titles: nested,
					id: entry.testId,
					repeatEachIndex: entry.repeatEachIndex,
					expectedStatus: declaration({ expectedStatus: 'passed', annotations: entry.annotations }),
				};
				tests.push(test);
				enclosing.set(key(test), ancestors);
				assert(
					Number.isSafeInteger(entry.retries) && entry.retries >= 0,
					`${path} invalid retry limit`,
				);
				const row = byIdentity.get(key(test));
				if (row) assert(row.attempts.length <= entry.retries + 1, `${path} extra retries`);
				// Locate the actual enclosing suite object. Parameterized siblings
				// can share both their declaration location and their leaf titles.
				const group = entry.annotations.find((a) => a.type === 'serial');
				if (group?.location)
					serial.set(
						key(test),
						ancestors.find((s) => isDeepStrictEqual(s.location, group.location)),
					);
			}
		}
	}
	for (const suite of suites) visit(suite, [], []);
	same(sorted(tests), sorted(expected), `${path} blob identities`);
	const pending = new Map();
	const seen = new Set();
	const refs = new Map(tests.map((t) => [wire(name, t.id), key(t)]));
	for (const test of tests) records.set(key(test), []);
	for (const [position, { method, params }] of events.slice(4, -1).entries()) {
		if (method === 'onTestBegin') {
			const { testId, result } = params;
			const identity = refs.get(wire(name, testId));
			const attempts = identity && records.get(identity);
			assert(attempts, `${path} extra identity ${testId}`);
			assert(text(result.id) && !seen.has(result.id), `${path} duplicate or missing result ID`);
			seen.add(result.id);
			assert.equal(result.retry, attempts.length, `${path} retry mismatch ${testId}`);
			assert(!attempts.length || attempts.at(-1).end, `${path} overlapping retries ${testId}`);
			const record = { identity, result, start: position, hooks: new Map() };
			attempts.push(record);
			pending.set(result.id, record);
		} else if (['onStepBegin', 'onStepEnd'].includes(method)) {
			const step = params?.step;
			const record = pending.get(params?.resultId);
			if (!record) continue;
			if (method === 'onStepBegin') {
				if (step.category === 'hook' && step.title === 'beforeAll hook')
					record.hooks.set(step.id, step.location);
			} else if (step.error) record.failedSetup ??= record.hooks.get(step.id);
		} else {
			assert.equal(method, 'onTestEnd', `${path} unexpected blob event ${method}`);
			const { test, result } = params;
			const begin = pending.get(result.id);
			assert(
				begin && begin.identity === refs.get(wire(name, test.testId)),
				`${path} missing start or wrong identity ${test.testId}`,
			);
			pending.delete(result.id);
			begin.end = position;
			begin.expectedStatus = test.expectedStatus;
			const row = byIdentity.get(begin.identity);
			const attempt = row.attempts[begin.result.retry];
			const label = `${path} ${test.testId} retry ${begin.result.retry}`;
			assert(attempt, `${label} extra attempt`);
			assert.equal(result.status, attempt.status, `${label} status mismatch`);
			const worker = begin.result.workerIndex;
			if (result.status === 'skipped' && row.expectedStatus !== 'skipped') {
				const annotation = result.annotations?.find((a) => ['skip', 'fixme'].includes(a.type));
				if (!annotation && attempt.reason === null) {
					assert(attempt !== row.attempts.at(-1), `unexplained runtime skip ${row.id}`);
					assert.equal(worker, -1, `${label} serial deferral has worker`);
					continue;
				}
				assert(Number.isInteger(worker) && worker >= 0, `${label} runtime skip without worker`);
				assert(
					annotation && (annotation.description ?? null) === attempt.reason,
					`${label} skip reason mismatch`,
				);
				assert.equal(test.expectedStatus, 'skipped', `${label} runtime skip status mismatch`);
				if (row.expectedStatus === 'failed')
					assert(
						result.annotations.some((a) => a.type === 'fail'),
						`${label} unexpected runtime skip`,
					);
				begin.runtimeSkip = true;
			} else {
				if (test.expectedStatus !== row.expectedStatus) {
					assert(
						row.expectedStatus === 'passed' &&
							test.expectedStatus === 'failed' &&
							result.annotations?.some((a) => a.type === 'fail'),
						`${label} expectation mismatch`,
					);
				}
				if (result.status !== 'skipped') {
					assert(Number.isInteger(worker) && worker >= 0, `${label} missing worker`);
				}
			}
		}
	}
	assert.equal(pending.size, 0, `${path} missing end`);
	for (const row of rows) {
		const evidence = records.get(key(row));
		assert.equal(evidence.length, row.attempts.length, `${path} missing start or retry ${row.id}`);
	}
	// Outside serial groups only a failed beforeAll defers tests: what is left of
	// the hook's own suite. The blob names no mode and no suite for a hook, so
	// require its failure between two attempts of the deferred test, declared
	// before any suite that holds the failed test alone. Retry numbers can differ.
	function followsFailedSetup(test, index, retry) {
		const ref = key(test);
		const { result, start } = records.get(ref)[retry];
		if (result.workerIndex !== -1) return false;
		const previous = records.get(ref)[retry - 1]?.end ?? -1;
		const suites = enclosing.get(ref);
		return tests.slice(0, index).some((peer) => {
			const id = key(peer);
			if (peer.repeatEachIndex !== test.repeatEachIndex) return false;
			// Another file is a suite of its own at line 0, before any hook.
			const own = enclosing.get(id).find((s) => !suites.includes(s));
			return records
				.get(id)
				.some(
					(r, i) =>
						r.failedSetup &&
						!['skipped', r.expectedStatus].includes(byIdentity.get(id).attempts[i].status) &&
						previous < r.start &&
						r.end < start &&
						(!own || precedes(r.failedSetup, own.location)),
				);
		});
	}
	// Blob-only authenticity check: a deferred callback must have a real
	// predecessor in this suite instance. It never supplies a test verdict.
	for (const [index, t] of tests.entries()) {
		const ref = key(t);
		const group = serial.get(ref);
		const attempts = byIdentity.get(ref).attempts;
		for (const a of attempts.slice(0, -1)) {
			if (a.status !== 'skipped') continue;
			const evidence = records.get(ref);
			const deferred = !evidence[a.retry].runtimeSkip && t.expectedStatus !== 'skipped';
			const witness =
				group &&
				tests.some((peer, j) => {
					const id = key(peer);
					if (
						serial.get(id) !== group ||
						peer.file !== t.file ||
						peer.repeatEachIndex !== t.repeatEachIndex
					)
						return false;
					const other = byIdentity.get(id).attempts[a.retry];
					return (
						other &&
						other.status !== 'skipped' &&
						other.status !== records.get(id)[a.retry].expectedStatus &&
						(!deferred || (j < index && records.get(id)[a.retry].end < evidence[a.retry].start))
					);
				});
			const label = `${path} ${t.id} retry ${a.retry}`;
			const explained = witness || followsFailedSetup(t, index, a.retry);
			if (deferred) {
				assert(explained, `${label} no failed serial predecessor or beforeAll hook`);
				const previous = a.retry === 0 ? 'passed' : evidence[a.retry - 1].expectedStatus;
				assert.equal(
					evidence[a.retry].expectedStatus,
					previous,
					`${label} invalid serial deferral`,
				);
			} else assert(explained, `${label} skipped retry outside failed serial group or setup`);
		}
	}
}

function precedes(a, b) {
	return a.file === b.file && (a.line < b.line || (a.line === b.line && a.column < b.column));
}

function checkLane(dir, lane, state) {
	const { remaining, refs, blobs, archives } = state;
	const { project, shard, passes } = lane;
	const id = `${project}-${shard}`;
	const names = passes.map((p) => p.name);
	const files = ['lane.json'];
	const rows = [];
	const access = id === 'desktop-1';
	if (access) assert.equal(names.shift(), 'a11y');
	assert(
		['priority', 'remainder', 'priority,remainder', 'native'].some((s) =>
			isDeepStrictEqual(s.split(','), names),
		),
		'invalid partitions',
	);
	for (const pass of passes) {
		const file = `${id}-${pass.name}.zip`;
		files.push(file);
		const digest = blobDigest(join(dir, file));
		assert.equal(pass.blobDigest, digest, `${file} blob digest mismatch`);
		assert(!blobs.has(digest), `duplicate blob ${file}`);
		blobs.add(digest);
		assert.equal(pass.status, 'passed', `${file} pass status mismatch`);
		nonempty(pass.assigned);
		const assigned = pass.assigned.map((id) => {
			const ref = refs.get(wire(project, id));
			assert(ref, `assignment ${file}: unexpected or duplicate ${id}`);
			return ref;
		});
		same(pass.results.map(key).sort(), assigned.sort(), `assignment ${file}`);
		for (const row of pass.results) {
			const identity = key(row);
			const expected = remaining.get(identity);
			assert(
				expected && expected.access === (pass.name === 'a11y'),
				`unexpected or duplicate ${row.id}`,
			);
			checkExecution(row, expected.test);
			remaining.delete(identity);
			rows.push(row);
		}
		archives.push({ path: join(dir, file), results: pass.results });
	}
	same(readdirSync(dir).sort(), files.sort(), id);
	return { rows, native: names[0] === 'native' };
}

function checkRun(actual, reference, scope) {
	for (const key of Object.keys(reference.run))
		same(actual.run?.[key], reference.run[key], `${scope} run.${key}`);
}
function checkCensus(actual, reference, scope) {
	checkRun(actual, reference, scope);
	same(actual.tests, reference.tests, `${scope} census identities`);
	same(actual.censusDigest, reference.censusDigest, `${scope} census digest`);
	same(actual, reference, `${scope} census header`);
}

function checkMerged(merged, run, rows) {
	const { results, ...header } = merged;
	const stats = {
		tests: results.length,
		retries: 0,
		expectedFailures: [],
		staticSkips: [],
		runtimeSkips: [],
	};
	checkRun(header, { run }, 'merged');
	same(header, { version: 1, run, status: 'passed' }, 'merged version or status');
	const remaining = new Map(rows.map((row) => [key(row), row]));
	const found = new Set();
	for (const row of results) {
		const label = `merged ${row.id}`;
		const ref = key(row);
		assert(!found.has(ref), `${label} duplicate identity`);
		found.add(ref);
		const expected = remaining.get(ref);
		if (!expected) {
			const matches = rows.filter((t) => t.id === row.id);
			assert(matches.length, `${label} extra identity`);
			assert(
				matches.some((t) => t.project === row.project),
				`${label} project mismatch`,
			);
			assert.fail(`mismatch: ${label} identity`);
		}
		const { attempts, outcome, ...test } = row;
		const { attempts: actual, outcome: terminal, ...identity } = expected;
		same(test, identity, `${label} identity`);
		assert(
			Array.isArray(attempts) && attempts.length === actual.length,
			`${label} retry count mismatch`,
		);
		for (const [i, a] of actual.entries()) {
			const item = attempts[i];
			const where = `${label} retry ${i}`;
			assert.equal(item.started, true, `${where} missing start`);
			assert.equal(item.ended, true, `${where} missing end`);
			assert.equal(item.status, a.status, `${where} status mismatch`);
			same(item, a, `${where} retry or reason`);
		}
		same(outcome, terminal, `${label} outcome`);
		remaining.delete(ref);
	}
	const missing = remaining.values().next().value;
	if (missing)
		assert.fail(`merged missing identity ${missing.id} (${missing.project} ${missing.file})`);
	return stats;
}

function inspect(dir, run, expected) {
	const input = json(expected);
	const entries = ['merged.json'];
	const rows = [];
	const blobs = new Set();
	const modes = new Set();
	const archives = [];
	for (const [project, count] of projects) {
		const reference = census(run, project, input[project].tests);
		checkCensus(input[project], reference, `independent ${project}`);
		const remaining = new Map(reference.tests.map((test) => [key(test), { test, access: false }]));
		const refs = new Map(reference.tests.map((t) => [wire(project, t.id), key(t)]));
		const signatures = new Set();
		for (let shard = 1; shard <= count; shard++) {
			const id = `${project}-${shard}`;
			entries.push(id);
			const folder = join(dir, id);
			const {
				shard: number,
				passes,
				planDigest,
				a11y,
				...listed
			} = json(join(folder, 'lane.json'));
			assert.equal(number, shard, `${id} lane ID mismatch`);
			assert.match(planDigest, /^[a-f0-9]{64}$/u, `${id} invalid plan digest`);
			checkCensus(listed, reference, id);
			if (id === 'desktop-1') {
				assert(a11y, `${id} missing accessibility census`);
				const access = census(run, project, input.a11y.tests);
				// Project-scoped natural keys and Playwright IDs must both be unique.
				census(run, project, [...reference.tests, ...access.tests]);
				checkCensus(input.a11y, access, 'independent a11y');
				checkCensus(a11y, access, 'desktop-1 a11y');
				for (const test of access.tests) {
					remaining.set(key(test), { test, access: true });
					refs.set(wire(project, test.id), key(test));
				}
			} else assert.equal(a11y, undefined, `${id} unexpected accessibility census`);
			const result = checkLane(
				folder,
				{ project, shard, passes },
				{ remaining, refs, blobs, archives },
			);
			const plan = input.plans[id];
			assert(plan, `${id} missing independent plan`);
			same(planDigest, plan.planDigest, `${id} plan digest`);
			same(
				passes.map(({ name, assigned }) => ({ name, assigned })),
				plan.passes,
				`${id} planned partitions`,
			);
			signatures.add(`${planDigest}:${result.native}`);
			modes.add(result.native);
			rows.push(...result.rows);
		}
		assert.equal(signatures.size, 1, `${project} inconsistent plan digest or native mode`);
		assert.equal(remaining.size, 0, `unassigned ${project} tests`);
	}
	same(Object.keys(input.plans).sort(), entries.slice(1).sort(), 'planned lane set');
	same(readdirSync(dir).sort(), entries.sort(), 'lane set');
	const merged = json(join(dir, 'merged.json'));
	const stats = checkMerged(merged, run, rows);
	const records = new Map();
	for (const archive of archives) checkBlob(archive.path, archive.results, records);
	for (const row of merged.results) acceptMerged(row, stats, records.get(key(row)));
	return { stats, rows: merged.results, modes, records };
}

if (import.meta.main) {
	try {
		const [command, target, output, ...extra] = process.argv.slice(2);
		assert.equal(extra.length, 0);
		if (command === 'list' && output) await list(target, output);
		else {
			assert(
				command === 'verify' && existsSync(output),
				'usage: list desktop|mobile|a11y OUTPUT or verify DIR EXPECTED.json (independent census and plan required)',
			);
			process.stdout.write(`${JSON.stringify(verify(target, runIdentity(), output))}\n`);
		}
	} catch (error) {
		console.error(error.message, 'Re-run all jobs in a single full attempt. Do not mix artifacts.');
		process.exitCode = 1;
	}
}

export function verify(dir, run, expected) {
	return inspect(dir, run, expected).stats;
}

// Qualification only. Assignments and run IDs may differ, not the tested tree.
export function compareSkips(candidate, control) {
	const evidence = ({ dir, run, expected }, native) => {
		const { rows, modes, records } = inspect(dir, run, expected);
		if (native) same([...modes], [true], 'native control mode');
		// Keep every worker-backed skip, including repeats and nonfinal ones.
		// Declared skips are in the census. Workerless deferrals have no reason.
		const tests = rows
			.map((test) => {
				const skips = test.attempts
					.filter((a) => records.get(key(test))[a.retry].runtimeSkip)
					.map((a) => [a.retry, a.reason]);
				return JSON.stringify([key(test), test.expectedStatus, skips]);
			})
			.sort();
		return [run.sha, run.lockDigest, run.configDigest, tests];
	};
	same(evidence(candidate, false), evidence(control, true), 'native skip control');
}

function declaration(test) {
	if (test.expectedStatus !== 'passed') return test.expectedStatus;
	const types = test.annotations.map((a) => a.type);
	if (types.includes('skip') || types.includes('fixme')) return 'skipped';
	return types.includes('fail') ? 'failed' : 'passed';
}
