/**
 * From repo root: impact [paths.json] -> E2E_IMPACT; plan census.json -> JSON.
 * Lane priority/remainder are IDs for membership filtering, not execution order
 * within a spec. Native means keep Playwright's shard filter on every lane.
 * Offline: calibrate DIR -> reviewed costs JSON; replay DIR -> model, not CI time.
 * DIR/runs.json is a sanitized, sealed first-attempt snapshot, not a blob tree.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { census } from './e2e-receipts.mjs';

const widths = new Map([
	['desktop', 5],
	['mobile', 3],
]);
const hash = (data) => createHash('sha256').update(data).digest('hex');
const digest = (data) => hash(JSON.stringify(data));
const numeric = (a, b) => a - b;
// Both callers sort unique spec paths. Do not use runner-dependent collation.
const byFile = (a, b) => (a.file < b.file ? -1 : 1);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const relative = (p) =>
	typeof p === 'string' &&
	!p.includes('\\') &&
	!p.includes('\0') &&
	!p.split('/').some((s) => ['', '.', '..'].includes(s));
const spec = (p) =>
	relative(p) && p.startsWith('apps/frontend/tests/e2e/') && p.endsWith('.spec.ts');
const compatible = (a, b) =>
	['lockDigest', 'configDigest'].every(
		(k) => typeof a[k] === 'string' && /^[0-9a-f]{64}$/u.test(a[k]) && a[k] === b[k],
	);
const workers = 4;
const limit = 32768;

function median(values) {
	const sorted = values.toSorted(numeric);
	const middle = Math.floor(sorted.length / 2);
	return (sorted[middle] + sorted.at(-1 - middle)) / 2;
}

function pathsFrom(text) {
	if (typeof text !== 'string' || Buffer.byteLength(text) > limit) return null;
	try {
		const paths = JSON.parse(text);
		if (
			Array.isArray(paths) &&
			paths.length &&
			paths.every(relative) &&
			new Set(paths).size === paths.length
		)
			return paths.sort();
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return null;
}

// Compare the action's expanded paths to the independent PR file count.
// Renames expand into two paths. An unexplained difference is not a clean diff.
export function impact(text, { event, count, ambiguous, truncated }) {
	const paths = pathsFrom(text);
	if (
		event !== 'pull_request' ||
		ambiguous ||
		truncated ||
		!paths ||
		String(paths.length) !== count
	)
		return null;
	return paths;
}

const topics = new Set(['wifi', 'audio', 'network', 'camera', 'auth', 'settings']);
function tokens(name) {
	return name
		.replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2')
		.replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
		.toLowerCase()
		.replace(/(?<![a-z0-9])wi[^a-z0-9/]*fi(?![a-z0-9])/gu, 'wifi')
		.split(/[^a-z0-9]+/u);
}
function predict(paths, files) {
	if (!paths) return null;
	const selected = new Set();
	for (const path of paths) {
		if (files.includes(path)) {
			selected.add(path);
			continue;
		}
		const keys = tokens(path);
		if (
			!/^apps\/(?:frontend|backend)\/src\//u.test(path) ||
			keys.some((k) =>
				['config', 'fixture', 'fixtures', 'helper', 'helpers', 'lock', 'shared', 'common'].includes(
					k,
				),
			)
		)
			return null;
		const matches = files.filter((f) =>
			tokens(posix.basename(f)).some((k) => topics.has(k) && keys.includes(k)),
		);
		if (!matches.length) return null;
		for (const file of matches) selected.add(file);
	}
	return [...selected].sort();
}

const shape = (obj, keys) => Object.keys(obj).toSorted().join(' ') === keys;
function calibrationError(costs, run) {
	if (costs === undefined) return 'missing';
	if (!Number.isInteger(costs?.version)) return 'invalid';
	if (costs.version !== 1) return 'version';
	if (!compatible(costs, run)) return 'fingerprint';
	const { sources, a11yMs, projects } = costs;
	if (
		!shape(costs, 'a11yMs configDigest lockDigest projects sources version') ||
		!projects ||
		!shape(projects, 'desktop mobile') ||
		!Array.isArray(sources) ||
		!sources.every(positive) ||
		sources.length !== 10 ||
		new Set(sources).size !== 10 ||
		typeof a11yMs !== 'number' ||
		!positive(2 * a11yMs) ||
		a11yMs > 86400000
	)
		return 'invalid';
	for (const project of widths.keys()) {
		const rows = projects[project];
		if (
			!Array.isArray(rows) ||
			!rows.every(
				(row) =>
					spec(row?.file) &&
					shape(row, 'count file ms') &&
					positive(row.count) &&
					typeof row.ms === 'number' &&
					Number.isSafeInteger(2 * row.ms) &&
					row.ms >= 0 &&
					row.ms <= 86400000,
			) ||
			new Set(rows.map((r) => r.file)).size !== rows.length ||
			!rows.some((r) => r.ms > 0)
		)
			return 'invalid';
	}
	return null;
}

function assign(groups, lanes, rows, predicted) {
	const measured = new Map(rows.map((row) => [row.file, row.ms]));
	const perCase = median(rows.map((r) => r.ms / r.count));
	const work = Array.from(groups, ([file, ids]) => ({
		file,
		ids,
		ms: measured.get(file) ?? perCase * ids.length,
	}));
	work.sort((a, b) => b.ms - a.ms || byFile(a, b));
	// Fill empty lanes first, even if the accessibility debit makes one expensive.
	const empty = new Set(lanes);
	for (const { file, ids, ms } of work) {
		const available = empty.size ? [...empty] : lanes;
		const lane = available.reduce((a, b) => (b.workerMs < a.workerMs ? b : a));
		empty.delete(lane);
		lane.workerMs += ms;
		const pass = predicted?.includes(file) ? lane.priority : lane.remainder;
		pass.push(...ids);
	}
}

function partition({ project, tests, run }, costs, changes) {
	const groups = new Map();
	for (const { file, id } of tests) {
		if (!groups.has(file)) groups.set(file, []);
		groups.get(file).push(id);
	}
	const width = widths.get(project);
	const error = calibrationError(costs, run);
	const reason = error ?? (groups.size < width ? 'groups' : null);
	const predicted = reason ? null : predict(changes, [...groups.keys()]);
	const lanes = Array.from({ length: width }, (_, index) => {
		const a11y = project === 'desktop' && index === 0;
		return {
			shard: index + 1,
			a11y,
			workerMs: a11y && !reason ? workers * costs.a11yMs : 0,
			priority: [],
			remainder: [],
		};
	});
	if (!reason) assign(groups, lanes, costs.projects[project], predicted);
	return {
		mode: reason ? 'native' : 'balanced',
		reason,
		predicted,
		lanes,
	};
}

export function plan(listed, costs, paths = null) {
	const canonical = census(listed.run, listed.project, listed.tests);
	const { run, project, censusDigest } = canonical;
	assert.equal(listed.version, 1);
	assert.equal(listed.censusDigest, censusDigest);
	const changes = pathsFrom(JSON.stringify(paths));
	const result = { version: 1, project, censusDigest, ...partition(canonical, costs, changes) };
	const input =
		result.reason && result.reason !== 'groups'
			? costs
			: [
					costs.version,
					costs.lockDigest,
					costs.configDigest,
					costs.sources.toSorted(numeric),
					costs.a11yMs,
					...[...widths.keys()].map((p) =>
						costs.projects[p].toSorted(byFile).map((r) => [r.file, r.ms, r.count]),
					),
				];
	return {
		...result,
		planDigest: digest([result, run.lockDigest, run.configDigest, input, changes]),
	};
}

// Consume functional reporter rows before final-outcome reduction hides retries.
export function shadow({ project, predicted, lanes }, rows) {
	const priority = new Set(lanes.flatMap((l) => l.priority));
	const report = { project, predicted, starts: [], failures: [], hits: [], misses: [] };
	for (const row of rows) {
		assert.equal(row.project, project);
		for (const { started, status, retry } of row.attempts) {
			const key = [row.id, retry];
			if (started) report.starts.push(key);
			if (status === 'skipped' || status === row.expectedStatus) continue;
			report.failures.push(key);
			if (predicted) (priority.has(row.id) ? report.hits : report.misses).push(key);
		}
	}
	return report;
}

function snapshot({ manifest, runs }, target, n) {
	assert(compatible(manifest, target), 'incompatible snapshot');
	assert(Array.isArray(runs) && runs.length === n, 'incomplete cohort');
	assert.equal(manifest.sha256, digest(runs), 'snapshot digest');
	const ids = new Set();
	for (const { id, event, run_attempt, conclusion, a11yMs, lanes } of runs) {
		assert(positive(id) && !ids.has(id), 'run identity');
		ids.add(id);
		assert(
			event === 'pull_request' && run_attempt === 1 && conclusion === 'success',
			'not a green PR first attempt',
		);
		assert(positive(a11yMs) && a11yMs <= 86400000, 'accessibility wall time');
		const seen = new Set();
		const tests = new Set();
		assert(Array.isArray(lanes) && lanes.length === 8, 'lane count');
		for (const lane of lanes) {
			const { project, total, shard } = lane;
			const key = `${project}/${shard}`;
			assert(
				total === widths.get(project) &&
					positive(shard) &&
					shard <= total &&
					!seen.has(key) &&
					lane.workers === workers,
				'lane identity',
			);
			seen.add(key);
			assert(Array.isArray(lane.tests) && lane.tests.length, 'empty lane');
			for (const t of lane.tests) {
				assert(
					typeof t.id === 'string' && t.id.trim() && !tests.has(t.id) && spec(t.file),
					'test identity',
				);
				tests.add(t.id);
				assert(
					Array.isArray(t.durations) &&
						t.durations.length >= 1 &&
						t.durations.length <= 3 &&
						t.durations.every((d) => Number.isSafeInteger(d) && d >= 0 && d <= 86400000),
					'attempt durations',
				);
			}
		}
	}
	return runs.toSorted((a, b) => a.id - b.id);
}

export function calibrate(data, target) {
	const runs = snapshot(data, target, 10);
	const projects = {};
	for (const project of widths.keys()) {
		const samples = runs.flatMap(({ lanes }) => {
			const tests = lanes.filter((l) => l.project === project).flatMap((l) => l.tests);
			return Array.from(
				Map.groupBy(tests, (t) => t.file),
				([file, rows]) => ({
					file,
					count: rows.length,
					ms: rows.reduce((sum, t) => sum + t.durations[0], 0),
				}),
			);
		});
		projects[project] = Array.from(
			Map.groupBy(samples, (s) => s.file),
			([file, rows]) => ({
				file,
				ms: median(rows.map((r) => r.ms)),
				count: rows.at(-1).count,
			}),
		).sort(byFile);
	}
	const costs = {
		version: 1,
		lockDigest: target.lockDigest,
		configDigest: target.configDigest,
		sources: runs.map((r) => r.id),
		a11yMs: median(runs.map((r) => r.a11yMs)),
		projects,
	};
	assert.equal(calibrationError(costs, target), null, 'invalid calibration');
	return costs;
}

function score({ id, lanes, a11yMs }, costs) {
	const original = [];
	const balanced = [];
	for (const project of widths.keys()) {
		const tests = lanes
			.filter((l) => l.project === project)
			.flatMap((l) => {
				const ms = l.tests.reduce((sum, t) => sum + t.durations[0], 0);
				original.push(ms / workers + (project === 'desktop' && l.shard === 1 ? a11yMs : 0));
				return l.tests;
			});
		// Reconstruct membership only. Held-out durations never reach the planner.
		const rows = tests.map(({ id, file }) => ({ file, id }));
		const assignment = partition({ project, tests: rows, run: costs }, costs, null);
		assert.equal(assignment.mode, 'balanced', 'native replay');
		const actual = new Map(tests.map((t) => [t.id, t.durations[0]]));
		for (const lane of assignment.lanes) {
			const ms = lane.remainder.reduce((sum, key) => sum + actual.get(key), 0);
			balanced.push(ms / workers + (lane.a11y ? a11yMs : 0));
		}
	}
	return { id, original: Math.max(...original), balanced: Math.max(...balanced) };
}

export function replay(data, costs) {
	const runs = snapshot(data, costs, 5);
	assert(runs[0].id > Math.max(...costs.sources), 'overlap or validation before training');
	const scores = runs.map((r) => score(r, costs));
	// Nearest-rank p90 is the maximum of exactly five observations.
	const stats = (key) => {
		const values = scores.map((s) => s[key]);
		return { median: median(values), p90: Math.max(...values) };
	};
	const original = stats('original');
	const balanced = stats('balanced');
	return {
		scores,
		original,
		balanced,
		improved: balanced.median < original.median && balanced.p90 <= original.p90,
	};
}

function read(path, size) {
	const info = lstatSync(path);
	assert(info.isFile() && info.size <= size, 'invalid file or size');
	return readFileSync(path, 'utf8');
}
function optional(path, size) {
	try {
		return read(path, size);
	} catch (error) {
		if (error.code === 'ENOENT') return undefined;
		return null;
	}
}
export function readCosts() {
	const text = optional('scripts/ci/e2e-costs.json', 1024 * 1024);
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text);
	} catch (error) {
		if (error instanceof SyntaxError) return null;
		throw error;
	}
}
function main([command, path, ...extra], env) {
	assert(!extra.length, 'extra arguments');
	if (command === 'impact')
		return impact(path ? optional(path, limit) : env.E2E_PATHS, {
			event: env.GITHUB_EVENT_NAME,
			count: env.E2E_CHANGED_COUNT,
			ambiguous: env.E2E_RENAME_AMBIGUOUS,
			truncated: env.E2E_TRUNCATED,
		});
	assert(path, 'missing input');
	const current = {
		lockDigest: hash(readFileSync('bun.lock')),
		configDigest: hash(readFileSync('apps/frontend/playwright.config.ts')),
	};
	if (command === 'plan') {
		const listed = JSON.parse(read(path, 8 * 1024 * 1024));
		assert(compatible(listed.run, current), 'stale census');
		return plan(
			listed,
			readCosts(),
			env.GITHUB_EVENT_NAME === 'pull_request' ? pathsFrom(env.E2E_IMPACT) : null,
		);
	}
	assert(command === 'calibrate' || command === 'replay', 'unknown command');
	const data = JSON.parse(read(`${path}/runs.json`, 8 * 1024 * 1024));
	if (command === 'calibrate') return calibrate(data, current);
	const costs = readCosts();
	assert.equal(calibrationError(costs, current), null, 'invalid replay costs');
	const result = replay(data, costs);
	if (!result.improved) process.exitCode = 1;
	return result;
}
if (import.meta.main) {
	try {
		process.stdout.write(`${JSON.stringify(main(process.argv.slice(2), process.env))}\n`);
	} catch (error) {
		console.error(`E2E planner: ${error.message}`);
		process.exitCode = 1;
	}
}
