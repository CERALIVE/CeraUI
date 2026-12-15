import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'bun';
import { collect } from './collect-pr-timing.mjs';
import * as timing from './pr-timing.mjs';
import { report as replay, summarizeAttempts as report } from './pr-timing.mjs';
import workflow from './pr-timing-workflow.json' with { type: 'json' };

const at = (s) => new Date(Date.UTC(2026, 11, 14, 0, 0, s)).toISOString();

function trials() {
	const native = {
		id: '1',
		run_attempt: 1,
		conclusion: 'success',
		appTree: 'a'.repeat(40),
		lock: 'b'.repeat(64),
		membership: 'c'.repeat(64),
		skips: 'd'.repeat(64),
		eligibility: 'e'.repeat(64),
		diagnostics: true,
	};
	const order = 'ubuntu microsoft chialab microsoft chialab ubuntu chialab ubuntu microsoft';
	const rotation = order.split(' ').map((arm, i) => ({
		...native,
		arm,
		id: String(i + 2),
		addedRetries: 0,
		addedFailures: 0,
		addedFlakes: 0,
		slowestMs: [60000, 40000, 31000, 50000, 32000, 70000, 9000, 5000, 8000][i],
		worstMs: 80000,
		totalMs: [100000, 120000, 120000, 119000, 125000, 92000, 110000, 130000, 140000][i],
	}));
	return { mode: 'trials', native, rotation };
}

test('trials: prefer qualified Microsoft at both inclusive limits', () => {
	const input = trials();
	input.rotation[8].worstMs = 90000;
	const result = timing.trials(input);
	expect(result).toEqual({
		mode: 'trials',
		winner: 'microsoft',
		arms: {
			ubuntu: {
				medianMs: 60000,
				medianTotalMs: 100000,
				worstMs: 80000,
				qualified: true,
				reasons: [],
			},
			microsoft: {
				medianMs: 40000,
				medianTotalMs: 120000,
				worstMs: 90000,
				qualified: true,
				reasons: [],
			},
			chialab: {
				medianMs: 31000,
				medianTotalMs: 120000,
				worstMs: 80000,
				qualified: true,
				reasons: ['insufficient saving against microsoft'],
			},
		},
	});
});

for (const [prep, total, winner] of [
	[30000, 120000, 'chialab'],
	[30001, 120000, 'microsoft'],
	[29999, 119999, 'chialab'],
	[45000, 120000, 'microsoft'],
]) {
	test(`trials: Chialab ${prep}/${total} against Microsoft`, () => {
		const input = trials();
		for (const i of [2, 4, 6])
			Object.assign(input.rotation[i], { slowestMs: prep, totalMs: total });
		expect(timing.trials(input).winner).toBe(winner);
	});
}

test('trials: smaller Chialab image with faster preparation but slower total loses', () => {
	const input = trials();
	input.rotation[1].totalMs = 119999;
	input.rotation[2].slowestMs = 20000;
	expect(timing.trials(input)).toMatchObject({
		winner: 'microsoft',
		arms: { chialab: { qualified: true, reasons: ['slower total than microsoft'] } },
	});
});

test('trials: a single cold preparation stall in any Chialab run keeps Microsoft', () => {
	for (const index of [2, 4, 6]) {
		const input = trials();
		input.rotation[2].slowestMs = 30000;
		expect(timing.trials(input).winner).toBe('chialab');
		input.rotation[index].worstMs = 90001;
		expect(timing.trials(input)).toMatchObject({
			winner: 'microsoft',
			arms: { chialab: { qualified: false, worstMs: 90001 } },
		});
	}
});

test('trials: both container totals one millisecond above the Ubuntu ceiling keep Ubuntu', () => {
	const input = trials();
	input.rotation[1].totalMs = 120001;
	expect(timing.trials(input).winner).toBe('chialab');
	input.rotation[2].totalMs = 120001;
	expect(timing.trials(input)).toMatchObject({
		winner: 'ubuntu',
		arms: { microsoft: { qualified: false }, chialab: { qualified: false, medianTotalMs: 120001 } },
	});
});

test('trials: neither container qualifies, retain Ubuntu with both reasons', () => {
	const input = trials();
	input.rotation[1].totalMs++;
	input.rotation[6].worstMs = 90001;
	expect(timing.trials(input)).toMatchObject({
		winner: 'ubuntu',
		arms: {
			microsoft: { qualified: false, reasons: ['total exceeds Ubuntu + 20s'] },
			chialab: { qualified: false, reasons: ['preparation exceeds 90s'] },
		},
	});
});

for (const [prep, winner] of [
	[50000, 'chialab'],
	[50001, 'ubuntu'],
	[49999, 'chialab'],
]) {
	test(`trials: Microsoft failed, compare ${prep} to Ubuntu even with higher total`, () => {
		const input = trials();
		input.rotation[3].conclusion = 'failure';
		// An ineligible Microsoft total must not veto savings against Ubuntu.
		input.rotation[1].totalMs = 119999;
		for (const i of [2, 4, 6]) input.rotation[i].slowestMs = prep;
		const result = timing.trials(input);
		expect(result.winner).toBe(winner);
		expect(result.arms.microsoft).toMatchObject({
			qualified: false,
			reasons: ['run 5: conclusion'],
		});
		expect(result.arms.chialab.reasons).toEqual(
			winner === 'ubuntu' ? ['insufficient saving against ubuntu'] : [],
		);
	});
}

test('trials: parity failures cannot be discarded or used as the reference', () => {
	for (const [key, bad] of Object.entries({
		membership: '0'.repeat(64),
		skips: '1'.repeat(64),
		eligibility: '2'.repeat(64),
		addedRetries: 1,
		addedFailures: 1,
		addedFlakes: 1,
		diagnostics: false,
		conclusion: 'cancelled',
	})) {
		for (const i of [1, 2]) {
			const input = trials();
			if (i === 2) input.rotation[2].slowestMs = 30000;
			input.rotation[i][key] = bad;
			const arm = input.rotation[i].arm;
			expect(timing.trials(input)).toMatchObject({
				winner: i === 1 ? 'chialab' : 'microsoft',
				arms: { [arm]: { qualified: false, reasons: [`run ${i + 2}: ${key}`] } },
			});
			input.rotation[0][key] = bad;
			expect(() => timing.trials(input)).toThrow('control');
		}
	}
});

for (const [path, select, key] of [
	['$', (input) => input, 'extra'],
	['$.native', (input) => input.native, 'addedFailures'],
	['$.rotation[0]', (input) => input.rotation[0], 'constructor'],
	['$.rotation[1]', (input) => input.rotation[1], 'addedFailure'],
	['$.rotation[8]', (input) => input.rotation[8], 'extra'],
	['$.rotation[6]', (input) => input.rotation[6], '__proto__'],
]) {
	test(`trials: reject unknown ${path}.${key} in both CLI forms`, () => {
		const input = trials();
		Object.defineProperty(select(input), key, { enumerable: true, value: 1 });
		const message = `Unknown trial field ${path}.${key}`;
		for (const args of [['trials'], []]) {
			const child = spawnSync(
				[process.execPath, join(import.meta.dir, 'pr-timing.mjs'), ...args, '/dev/stdin'],
				{ stdin: Buffer.from(JSON.stringify(input)) },
			);
			expect(child.exitCode).toBe(1);
			expect(child.stdout.toString()).toBe('');
			expect(child.stderr.toString()).toBe(`Invalid timing input: ${message}\n`);
		}
		expect(() => timing.trials(input)).toThrow(message);
	});
}

test('trials: reject an unexpected nested object in every rotation position', () => {
	for (const index of trials().rotation.keys()) {
		const input = trials();
		input.rotation[index] = { parity: { addedFailure: 1 }, ...input.rotation[index] };
		expect(() => timing.trials(input)).toThrow(`Unknown trial field $.rotation[${index}].parity`);
	}
});

test('trials: malformed fields invalidate the whole experiment, not just one arm', () => {
	const input = trials();
	for (const row of [input.native, ...input.rotation]) {
		for (const [key, original] of Object.entries(row)) {
			const invalid = [
				undefined,
				null,
				'',
				' ',
				[original],
				{},
				Number.NaN,
				Number.POSITIVE_INFINITY,
				-1,
				1.5,
				Number.MAX_SAFE_INTEGER + 1,
			];
			if (typeof original !== 'boolean') invalid.push(false);
			if (typeof original !== 'string') invalid.push(String(original));
			if (key === 'conclusion') invalid.push('unknown');
			if (['membership', 'skips', 'eligibility'].includes(key)) invalid.push('not-a-digest');
			for (const value of invalid) {
				row[key] = value;
				expect(() => timing.trials(input)).toThrow();
			}
			row[key] = original;
		}
	}
	for (const key of ['mode', 'native', 'rotation']) {
		for (const value of [undefined, null, {}, [], false, 1, '']) {
			expect(() => timing.trials({ ...input, [key]: value })).toThrow();
		}
	}
});

test('trials: missing, additional and unbalanced rotations are invalid', () => {
	const trial = trials();
	expect(() => timing.trials({ ...trial, mode: ['trials'] })).toThrow('mode');
	expect(() => timing.trials({ ...trial, rotation: null })).toThrow('rotation');
	expect(() => timing.trials({ ...trial, rotation: { ...trial.rotation, length: 9 } })).toThrow(
		'Invalid trial rotation',
	);
	const extra = { ...trial.rotation[0], id: '11', arm: undefined };
	expect(() => timing.trials({ ...trial, rotation: [...trial.rotation, extra] })).toThrow(
		'Invalid trial rotation',
	);
	for (const change of [
		(rows) => rows.pop(),
		(rows) => rows.push({ ...rows[0], id: '11' }),
		(rows) => {
			rows[3].arm = 'ubuntu';
			rows[5].arm = 'microsoft';
		},
		(rows) => {
			rows[8].arm = 'other';
		},
		(rows) => {
			rows[0].arm = ['ubuntu'];
		},
	]) {
		const input = trials();
		change(input.rotation);
		expect(() => timing.trials(input)).toThrow('rotation');
	}
});

test('trials: reject mixed trees, locks, reused IDs, reruns and impossible durations', () => {
	for (const patch of [
		{ appTree: '0'.repeat(40) },
		{ appTree: ['a'.repeat(40)] },
		{ lock: '1'.repeat(64) },
		{ lock: ['b'.repeat(64)] },
		{ id: Number.MAX_SAFE_INTEGER + 1 },
		{ id: '1' },
		{ id: '2' },
		{ id: 100 },
		{ id: 1 },
		{ id: 2 },
		{ id: 0 },
		{ id: 1.5 },
		{ run_attempt: 2 },
		{ run_attempt: '1' },
		{ slowestMs: -1 },
		{ slowestMs: 80001 },
		{ worstMs: 7999 },
		{ worstMs: 140001 },
		{ totalMs: 79999 },
		{ slowestMs: 0.5 },
		{ worstMs: '80000' },
		{ totalMs: null },
		{ totalMs: Number.MAX_SAFE_INTEGER + 1 },
	]) {
		const input = trials();
		Object.assign(input.rotation[8], patch);
		expect(() => timing.trials(input)).toThrow('run');
	}
	const input = trials();
	Object.assign(input.rotation[8], { slowestMs: 0, worstMs: 0, totalMs: 0 });
	expect(timing.trials(input).winner).toBe('microsoft');
});

test('trials: native reference needs valid digests, completion and diagnostics', () => {
	const trial = trials();
	trial.native.diagnostics = 1;
	expect(() => timing.trials(trial)).toThrow('native');
	for (const key of [
		'appTree',
		'lock',
		'membership',
		'skips',
		'eligibility',
		'diagnostics',
		'conclusion',
		'id',
		'run_attempt',
	]) {
		for (const value of [undefined, '', [trials().native[key]]]) {
			const input = trials();
			input.native[key] = value;
			expect(() => timing.trials(input)).toThrow('native');
		}
	}
});

test('trials: CLI isolates both trial forms from PR latency and rejects malformed data silently on stdout', () => {
	const dir = mkdtempSync(join(tmpdir(), 'trials-'));
	const path = join(dir, 'input.json');
	function invoke(text, ...args) {
		writeFileSync(path, text);
		const child = spawnSync([
			process.execPath,
			join(import.meta.dir, 'pr-timing.mjs'),
			...args,
			path,
		]);
		return { exit: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
	}
	try {
		const valid = JSON.stringify(trials());
		for (const args of [['trials'], []]) {
			const result = invoke(valid, ...args);
			expect(result).toMatchObject({ exit: 0, err: '' });
			expect(JSON.parse(result.out)).toEqual(timing.trials(trials()));
			for (const [key, value] of Object.entries({
				addedFailures: '0',
				addedFlakes: [0],
				addedRetries: false,
				diagnostics: 'true',
				eligibility: [],
				membership: {},
				skips: 10,
				conclusion: 42,
			})) {
				const input = trials();
				input.rotation[key === 'addedFailures' ? 1 : 6][key] = value;
				expect(invoke(JSON.stringify(input), ...args)).toMatchObject({ exit: 1, out: '' });
			}
		}
		for (const text of [
			'garbage',
			valid.slice(0, -1),
			'{}',
			valid.replace('"trials"', '"other"'),
		]) {
			expect(invoke(text, 'trials')).toMatchObject({ exit: 1, out: '' });
		}
		expect(invoke(valid, 'unknown')).toMatchObject({ exit: 1, out: '' });
		expect(invoke(valid, 'trials', 'extra')).toMatchObject({ exit: 1, out: '' });
		expect(invoke('null').err).toContain('manifest');
		expect(invoke('{}', 'trials').err).toContain('Expected trials mode');
		expect(invoke(valid.replace('"trials"', '["trials"]')).err).toContain(
			'Missing snapshot manifest',
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
const span = (name, start, end, conclusion = 'success') => ({
	name,
	started_at: at(start),
	completed_at: at(end),
	conclusion,
});
const merge = 'Merge E2E blob reports';
const summary = 'Test (unit + E2E guardrails)';
const backend = 'BE unit (bun) + exec-guard + biome';
const visual = 'Visual subset (pinned container)';
const requirements = new Map(
	workflow.groups.flatMap((group) => group.jobs.map((name) => [name, group.steps])),
);

function attempt(id = 1, seconds = 60) {
	const jobs = [];
	function add(name, start, end, steps = [span('Work', start, end)]) {
		jobs.push({ id: jobs.length + 1, ...span(name, start, end), steps });
	}
	add('Change detection', 2, 5);
	add('E2E setup (package deps, browser cache, frontend build)', 6, 12, [
		span('Install Playwright browsers', 7, 8),
		span('Build frontend once', 8, 12),
	]);
	add('Journal conformance (systemd 257)', 6, 8);
	add('Tech-debt + spec guardrails + workflow shape', 6, 8);
	add('Build amd64', 6, 8);
	add('Build arm64', 6, 8);
	add(backend, 6, 40, [
		span('Release/package contract gate', 7, 20),
		span('Unit tests (bun)', 21, 40),
	]);
	for (let i = 1; i <= 4; i++) add(`FE unit shard ${i}/4`, 6, 8);
	add('Merge FE unit blob reports', 9, 10, [
		span('Download vitest blob reports', 9, 9),
		span('Merge vitest reports', 9, 10),
	]);
	for (const [project, total] of [
		['desktop', 5],
		['mobile', 3],
	]) {
		for (let i = 1; i <= total; i++) {
			const steps = [span('Install Playwright system dependencies', 16, 18)];
			const name = `E2E (${project} shard ${i}/${total})`;
			const names = requirements.get(name);
			if (project === 'desktop' && i === 1)
				steps.push(
					span(
						names.find((s) => s.startsWith('Accessibility gate')),
						19,
						22,
					),
				);
			steps.push(
				span(
					names.find((s) => s.startsWith('Functional E2E')),
					23,
					35,
				),
			);
			add(name, 15, 38, steps);
		}
	}
	add('Visual subset (pinned container)', 13, 14, []);
	jobs.at(-1).conclusion = 'skipped';
	add(merge, 41, 45, [span('Merge HTML report', 41, 44), span('Upload merged E2E report', 44, 45)]);
	add(summary, seconds - 2, seconds);
	for (const job of jobs) {
		for (const name of requirements.get(job.name)) {
			if (!job.steps.some((step) => step.name === name))
				job.steps.push({
					...span(name, 0, 0),
					started_at: job.started_at,
					completed_at: job.started_at,
				});
		}
	}
	return {
		id,
		created_at: at(0),
		updated_at: at(500),
		head_sha: 'a'.repeat(40),
		run_attempt: 1,
		event: 'pull_request',
		conclusion: 'success',
		jobs,
	};
}

test('creation to summary includes gaps, not updated time or combined runner time', () => {
	const result = report({ runs: [attempt(), attempt(2, 67)] });
	expect(result.green).toEqual({
		count: 2,
		median: 63.5,
		p90: 67,
		last: { [merge]: 2 },
		worst: { id: 2, seconds: 67 },
	});
	const row = result.attempts[0];
	expect(row.runnerSeconds).toBe(250);
	expect(row.jobs[backend].steps['Release/package contract gate']).toBe(13);
	expect(row.jobs[merge]).toMatchObject({ gap: 3, execution: 4, finish: 45 });
	expect(row.jobs['E2E (desktop shard 1/5)']).toMatchObject({
		gap: 3,
		browserPreparation: 2,
		functional: 12,
		accessibility: 3,
	});
});

test('nearest rank excludes the slowest of ten while median averages the middle pair', () => {
	const runs = Array.from({ length: 10 }, (_, i) => attempt(i + 1, 70 - i));
	expect(report({ runs }).green).toMatchObject({ median: 65.5, p90: 69 });
});

test('p90 uses rank 28 of 31 and rank 6 of 6, not the next lower observation', () => {
	const seconds = [
		731, 744, 754, 764, 767, 789, 791, 798, 807, 821, 823, 826, 833, 837, 843, 846, 850, 859, 862,
		877, 879, 882, 886, 910, 910, 917, 997, 1081, 1082, 1277, 1402,
	];
	const sample = (values) => report({ runs: values.map((s, i) => attempt(i + 1, s)) }).green;
	expect(sample(seconds)).toMatchObject({ median: 846, p90: 1081 });
	expect(sample(seconds.slice(0, 19)).p90).toBe(859);
	expect(sample([886, 997, 846, 1082, 862, 1402])).toMatchObject({ median: 941.5, p90: 1402 });
});

test('each individual shard can set its merge gap', () => {
	for (const [key, target, mergeStart] of [
		['test-fe', 'Merge FE unit blob reports', 45],
		['test-e2e', merge, 191],
	]) {
		const shards = workflow.groups
			.filter((group) => group.key === key)
			.flatMap((group) => group.jobs);
		for (const name of shards) {
			const run = attempt(1, 210);
			const merger = run.jobs.find((job) => job.name === target);
			merger.started_at = at(mergeStart);
			merger.completed_at = at(mergeStart + 1);
			for (const step of merger.steps) {
				step.started_at = merger.started_at;
				step.completed_at = merger.completed_at;
			}
			run.jobs.find((job) => job.name === name).completed_at = at(mergeStart - 3);
			expect(report({ runs: [run] }).attempts[0].jobs[target].gap).toBe(3);
		}
	}
});

test('earlier backend start wins on finish; merge gaps use the last shard of each project', () => {
	const run = attempt(7, 75);
	const find = (name) => run.jobs.find((job) => job.name === name);
	find(backend).completed_at = at(70);
	find('FE unit shard 3/4').completed_at = at(9);
	find('E2E (mobile shard 3/3)').completed_at = at(40);
	find(visual).conclusion = 'success';
	const desktop = 'E2E (desktop shard 1/5)';
	const mobile = 'E2E (mobile shard 3/3)';
	find(mobile).steps.unshift(span('Accessibility gate', 16, 16, 'skipped'));
	const result = report({ runs: [run, attempt(8)] });
	expect(result.green.last).toEqual({ [backend]: 1, [merge]: 1 });
	const row = result.attempts[0];
	expect([row.id, row.last, row.seconds, row.conclusion]).toEqual([7, backend, 75, 'success']);
	expect(row.jobs[backend]).toMatchObject({ id: 7, start: 6, finish: 70, execution: 64, gap: 1 });
	expect(row.jobs[merge].gap).toBe(1);
	expect(row.jobs['Merge FE unit blob reports'].gap).toBe(0);
	expect(row.jobs[summary].gap).toBe(3);
	expect(row.jobs['Change detection'].gap).toBe(2);
	expect(row.jobs[visual].gap).toBe(1);
	expect(row.jobs[desktop].beforeTests).toBe(4);
	expect(row.jobs['E2E (desktop shard 5/5)'].gap).toBe(3);
	expect(row.jobs[mobile].beforeTests).toBe(8);
	expect(row.jobs[mobile].steps).not.toHaveProperty('Accessibility gate');
	expect(result.attempts[1].jobs).not.toHaveProperty(visual);
	expect(row.firstFailure).toBeNull();
});

test('job and step lookups have no inherited names', () => {
	const row = report({ runs: [attempt()] }).attempts[0];
	expect(Object.getPrototypeOf(row.jobs)).toBeNull();
	expect(Object.getPrototypeOf(row.jobs[backend].steps)).toBeNull();
});

test('partial failures preserve the first failing step despite duplicate or absent diagnostics', () => {
	const run = attempt();
	run.conclusion = 'failure';
	const lane = run.jobs.find((job) => job.name === 'E2E (desktop shard 5/5)');
	lane.conclusion = 'failure';
	lane.steps = [span('Setup', 15, 16), span('Setup', 16, 17, 'failure')];
	const result = report({ runs: [run] });
	expect(result.excluded.failed).toEqual([1]);
	expect(result.attempts[0].firstFailure).toEqual({ job: lane.name, step: 'Setup', seconds: 17 });
});

test('a failed visual job cannot be treated as the permitted skip', () => {
	const run = attempt();
	run.jobs.find((job) => job.name === visual).conclusion = 'failure';
	expect(() => report({ runs: [run] })).toThrow(`missing or unsuccessful ${visual}`);
});

test('other terminal results stay visible outside successful latency', () => {
	const outcomes = [
		'timed_out',
		'action_required',
		'neutral',
		'skipped',
		'stale',
		'startup_failure',
	];
	const runs = outcomes.map((conclusion, i) => ({ ...attempt(i + 1), conclusion, jobs: [] }));
	const result = report({ runs });
	expect(result.green.count).toBe(0);
	expect(result.excluded.failed).toEqual([1, 2, 3, 4, 5, 6]);
	expect(result.attempts.map((row) => row.conclusion)).toEqual(outcomes);
});

test('unknown cancelled spans stay unknown across later work and missing predecessors', () => {
	const cancelled = attempt(6);
	cancelled.conclusion = 'cancelled';
	cancelled.jobs[0].completed_at = null;
	cancelled.jobs[1].started_at = null;
	cancelled.jobs[2].steps = [span('no timestamp', 6, 5, 'failure')];
	cancelled.jobs[2].steps[0].completed_at = null;
	cancelled.jobs[3].steps = [span('real failure', 6, 7, 'failure'), span('later', 7, 8, 'failure')];
	const result = report({ runs: [cancelled] });
	const row = result.attempts[0];
	expect(row.runnerSeconds).toBeNull();
	expect(row.jobs[cancelled.jobs[1].name].gap).toBeNull();
	expect(row.jobs[visual]).toBeUndefined();
	expect(row.jobs[cancelled.jobs[2].name].gap).toBeNull();
	expect(row.firstFailure).toEqual({
		job: cancelled.jobs[3].name,
		step: 'real failure',
		seconds: 7,
	});
	expect(result.green).toEqual({ count: 0, median: null, p90: null, worst: null, last: {} });
});

test('only the highest observed attempt supplies latest counts regardless of order', () => {
	const first = attempt();
	const second = { ...attempt(), run_attempt: 2, conclusion: 'failure' };
	const third = { ...attempt(), run_attempt: 3, conclusion: 'cancelled' };
	const result = report({ runs: [third, first, second] });
	expect(result.latest).toEqual({ cancelled: 1 });
	expect(result.excluded.reruns).toEqual([1]);
	expect(result.attempts.map((r) => r.id)).toEqual([1]);
	const sameAttempt = { ...first, latest: { run_attempt: 1, conclusion: 'failure' } };
	expect(report({ runs: [sameAttempt] }).latest).toEqual({ success: 1 });
	const newer = { ...first, latest: { run_attempt: 2, conclusion: 'success' } };
	expect(report({ runs: [second, newer] }).latest).toEqual({ failure: 1 });
});

test('equal failure timestamps preserve the first observed failure', () => {
	const run = attempt();
	run.conclusion = 'failure';
	run.jobs[0].steps = [span('first', 2, 4, 'failure'), span('second', 3, 4, 'failure')];
	expect(report({ runs: [run] }).attempts[0].firstFailure).toEqual({
		job: 'Change detection',
		step: 'first',
		seconds: 4,
	});
});

// Unexpanded job names from docs-only Build Check attempts 47870832598 and 45484894554.
function hostedDocs() {
	const run = attempt();
	const names = [
		backend,
		`FE unit shard ${'$'}{{ matrix.shard }}/4`,
		'Tech-debt + spec guardrails + workflow shape',
		'E2E setup (package deps, browser cache, frontend build)',
		'Journal conformance (systemd 257)',
		`Build ${'$'}{{ matrix.arch }}`,
		`E2E (${'$'}{{ matrix.project }} shard ${'$'}{{ matrix.shard }}/${'$'}{{ matrix.total }})`,
		'Merge FE unit blob reports',
		merge,
		visual,
	];
	run.jobs = [
		run.jobs[0],
		...names.map((name, i) => ({ id: 100 + i, ...span(name, 5, 5, 'skipped'), steps: [] })),
		run.jobs.at(-1),
	];
	return run;
}

test('hosted collapsed skips survive collection and replay without changing code latency', async () => {
	const docs = hostedDocs();
	const collected = await collect(sdkFor(docs));
	expect(replay(collected).excluded.docs).toEqual([49185183442, 49406268978]);
	const result = report({ runs: [docs, attempt(2, 1402)] });
	expect(result.excluded.docs).toEqual([1]);
	expect(result.green).toMatchObject({ count: 1, median: 1402, p90: 1402 });
	expect(result.attempts[0].runnerSeconds).toBe(5);
	const mixed = hostedDocs();
	mixed.jobs.find((j) => j.name.startsWith('FE unit')).name = 'FE unit shard 1/4';
	mixed.jobs.find((j) => j.name.startsWith('Build $')).name = 'Build amd64';
	expect(report({ runs: [mixed] }).excluded.docs).toEqual([1]);
});

test('matrix representatives cannot replace a missing group or completed code lane', async () => {
	const docs = hostedDocs();
	docs.jobs.find((j) => j.name === backend).name = 'E2E (desktop shard 2/5)';
	await expect(collect(sdkFor(docs))).rejects.toThrow('missing or unsuccessful');
	const expanded = hostedDocs();
	expanded.jobs.find((j) => j.name.startsWith('FE unit')).name = 'FE unit shard 1/4';
	expanded.jobs.find((j) => j.name.startsWith('Build $')).name = 'Build arm64';
	expanded.jobs.find((j) => j.name.startsWith('E2E (')).name = 'E2E (desktop shard 1/5)';
	expanded.jobs.find((j) => j.name === backend).name = 'E2E (desktop shard 2/5)';
	expect(() => report({ runs: [expanded] })).toThrow('missing or unsuccessful');
	const code = attempt();
	code.jobs.find((j) => j.name === 'FE unit shard 4/4').name =
		`FE unit shard ${'$'}{{ matrix.shard }}/4`;
	expect(() => report({ runs: [code] })).toThrow('missing or unsuccessful FE unit shard 4/4');
	const partial = hostedDocs();
	partial.jobs.find((j) => j.name === backend).conclusion = 'success';
	expect(() => report({ runs: [partial] })).toThrow('missing or unsuccessful');
});

test('only recognized skipped jobs and a complete successful gate qualify as docs', () => {
	const docs = attempt();
	const representatives = new Set();
	docs.jobs = docs.jobs.filter((job) => {
		const key = workflow.groups.find((group) => group.jobs.includes(job.name)).key;
		if (representatives.has(key)) return false;
		representatives.add(key);
		if (key !== 'changes' && key !== 'test') job.conclusion = 'skipped';
		return true;
	});
	expect(report({ runs: [docs] }).excluded.docs).toEqual([1]);
	for (const change of [
		(jobs) => {
			jobs[0].conclusion = 'failure';
		},
		(jobs) => {
			jobs.at(-1).completed_at = null;
		},
		(jobs) => {
			jobs.at(-1).conclusion = 'cancelled';
		},
		(jobs) => {
			jobs[1].name = 'unknown job';
		},
		(jobs) => {
			jobs.splice(1, 13);
		},
	]) {
		const run = attempt();
		for (const job of run.jobs.slice(1, -1)) job.conclusion = 'skipped';
		change(run.jobs);
		expect(() => report({ runs: [run] })).toThrow('Run 1');
	}
	const failed = attempt(2);
	failed.conclusion = 'failure';
	failed.jobs.at(-1).conclusion = null;
	expect(report({ runs: [failed] }).excluded.unfinishedSummary).toEqual([2]);
});

test('empty and unrecognized conclusions are invalid, including latest metadata', () => {
	for (const conclusion of ['', ' ', 'unknown', false]) {
		expect(() => report({ runs: [{ ...attempt(), conclusion }] })).toThrow(
			conclusion === '' ? 'Run 1: missing conclusion' : 'Run 1: unknown conclusion',
		);
		expect(() =>
			report({ runs: [{ ...attempt(), latest: { run_attempt: 2, conclusion } }] }),
		).toThrow('invalid latest');
	}
	for (const run_attempt of [0, 1.5]) {
		expect(() =>
			report({ runs: [{ ...attempt(), latest: { run_attempt, conclusion: 'success' } }] }),
		).toThrow('invalid latest');
	}
});

test('missing jobs or start times in partial attempts produce unknown gaps, not zero', () => {
	const partial = attempt(9);
	partial.conclusion = null;
	partial.jobs.pop();
	partial.jobs.shift();
	const result = report({ runs: [partial] });
	expect(result.excluded.missingSummary).toEqual([9]);
	expect(result.attempts[0].jobs[backend].gap).toBeNull();
	const cancelled = attempt(10);
	cancelled.conclusion = 'cancelled';
	cancelled.jobs[1].started_at = null;
	expect(report({ runs: [cancelled] }).attempts[0].jobs[cancelled.jobs[1].name].gap).toBeNull();
});

test('zero elapsed seconds are a measurement rather than missing data', () => {
	const run = attempt();
	for (const job of run.jobs) {
		for (const item of [job, ...job.steps]) {
			item.started_at = run.created_at;
			item.completed_at = run.created_at;
		}
	}
	const result = report({ runs: [run] });
	expect(result.green.p90).toBe(0);
	expect(result.green.median).toBe(0);
	expect(result.attempts[0].runnerSeconds).toBe(0);
});

test('unexpected accessibility execution outside desktop one invalidates the run', () => {
	const run = attempt(25);
	const lane = run.jobs.find((job) => job.name === 'E2E (mobile shard 1/3)');
	lane.steps.push(span('Accessibility gate', 19, 22));
	expect(() => report({ runs: [run] })).toThrow(
		`Run 25: incomplete browser steps for ${lane.name}`,
	);
});

for (const [name, mutate] of [
	['missing lane', (jobs) => jobs.splice(12, 1)],
	[
		'duplicate replacing a lane',
		(jobs) => {
			jobs[12].name = jobs[13].name;
		},
	],
	['missing backend', (jobs) => jobs.splice(6, 1)],
	[
		'skipped backend',
		(jobs) => {
			jobs[6].conclusion = 'skipped';
		},
	],
	[
		'inverted job',
		(jobs) => {
			jobs[6].completed_at = at(4);
		},
	],
	[
		'inverted step',
		(jobs) => {
			jobs[6].steps[0].started_at = at(30);
		},
	],
	[
		'step outside job',
		(jobs) => {
			jobs[6].steps[0].completed_at = at(41);
		},
	],
	['missing browser preparation', (jobs) => jobs[12].steps.shift()],
	['missing accessibility', (jobs) => jobs[12].steps.splice(1, 1)],
	['missing functional step', (jobs) => jobs[12].steps.splice(2, 1)],
	['missing summary', (jobs) => jobs.pop()],
	[
		'unfinished summary',
		(jobs) => {
			jobs.at(-1).completed_at = null;
		},
	],
	[
		'premature summary',
		(jobs) => {
			jobs.at(-1).started_at = at(42);
		},
	],
]) {
	test(`reject incomplete green: ${name}`, () => {
		const broken = attempt(2);
		mutate(broken.jobs);
		expect(() => report({ runs: [attempt(), broken] })).toThrow(/run 2/i);
	});
}

test('a retry alone cannot fill a gap in an otherwise green cohort', () => {
	expect(() => report({ runs: [attempt(), { ...attempt(2), run_attempt: 2 }] })).toThrow(
		/first attempt.*2/i,
	);
});

test('job inversion is rejected independently of step containment', () => {
	const run = attempt();
	const job = run.jobs.find((j) => j.name === 'Build amd64');
	job.completed_at = at(5);
	for (const step of job.steps) step.conclusion = 'skipped';
	expect(() => report({ runs: [run] })).toThrow(
		'Run 1: inverted or invalid duration for Build amd64',
	);
});

test('an observed retry cannot disappear behind stale latest metadata', () => {
	const retry = {
		...attempt(2),
		run_attempt: 2,
		latest: { run_attempt: 1, conclusion: 'success' },
	};
	expect(() => report({ runs: [attempt(), retry] })).toThrow('Missing first attempt for run 2');
});

test('a successful retry cannot erase a cancellation after all jobs finished', () => {
	const cancelled = {
		...attempt(),
		conclusion: 'cancelled',
		latest: { run_attempt: 2, conclusion: 'success' },
	};
	expect(report({ runs: [cancelled] }).green.count).toBe(0);
});

for (const step of [
	'Release/package contract gate',
	'Unit tests (bun)',
	'Merge HTML report',
	'Upload merged E2E report',
	'Merge vitest reports',
	'Build frontend once',
	'Install Playwright browsers',
]) {
	test(`require measured step ${step}`, () => {
		const run = attempt();
		for (const job of run.jobs) job.steps = job.steps.filter((s) => s.name !== step);
		expect(() => report({ runs: [run] })).toThrow(`missing step ${step}`);
	});
}

test('reject absent result, missing or duplicate IDs and fabricated docs skips', () => {
	const run = attempt();
	const be = run.jobs.find((j) => j.name === backend);
	be.id = undefined;
	expect(() => report({ runs: [run] })).toThrow('Run 1: invalid job ID');
	be.id = 0;
	expect(() => report({ runs: [run] })).toThrow('invalid job ID');
	be.id = run.jobs[0].id;
	expect(() => report({ runs: [run] })).toThrow('duplicate job');
	expect(() => report({ runs: [{ ...attempt(), conclusion: undefined }] })).toThrow(
		'missing conclusion',
	);
	expect(() => report({ runs: [{ ...attempt(), conclusion: null }] })).toThrow(
		'missing conclusion',
	);
	const docs = attempt();
	const skip = { ...docs.jobs[1], conclusion: 'skipped' };
	docs.jobs = [docs.jobs[0], ...Array(10).fill(skip), docs.jobs.at(-1)];
	expect(() => report({ runs: [docs] })).toThrow('duplicate job');
	docs.jobs = docs.jobs.map((job, i) => ({ ...job, id: i + 1 }));
	expect(() => report({ runs: [docs] })).toThrow('duplicate job');
});

test('reject invalid attempt identity and timing metadata', () => {
	expect(() => report({ runs: { length: 1 } })).toThrow('nonempty runs');
	expect(() => report({ runs: [] })).toThrow('nonempty runs');
	for (const patch of [
		{ event: 'push' },
		{ id: '1' },
		{ head_sha: 'bad' },
		{ run_attempt: 1.5 },
		{ run_attempt: 0 },
		{ jobs: null },
		{ created_at: 'bad' },
	]) {
		expect(() => report({ runs: [{ ...attempt(), ...patch }] })).toThrow(
			'Invalid or duplicate run',
		);
	}
	const run = attempt();
	const job = run.jobs[0];
	job.steps = null;
	expect(() => report({ runs: [run] })).toThrow(
		'Run 1: invalid timing or missing steps for Change detection',
	);
	job.steps = [];
	expect(() => report({ runs: [run] })).toThrow('missing steps');
	job.steps = [span('Work', 1, 5)];
	expect(() => report({ runs: [run] })).toThrow('invalid step');
	job.steps = [span('Work', 2, 5, 'failure')];
	expect(() => report({ runs: [run] })).toThrow('invalid step');
	job.steps = [span('', 2, 5)];
	expect(() => report({ runs: [run] })).toThrow('invalid or duplicate step');
	job.steps = [span('Work', 2, 5)];
	job.started_at = at(-1);
	expect(() => report({ runs: [run] })).toThrow('invalid timing');
});

test('duplicate step names, extra jobs and repeated attempts cannot overwrite measurements', () => {
	const run = attempt();
	const job = run.jobs[0];
	job.steps.push({ ...job.steps[0] });
	expect(() => report({ runs: [run] })).toThrow(
		'Run 1: invalid or duplicate step for Change detection',
	);
	job.steps.pop();
	run.jobs.push({ ...job, id: 100, name: 'Unknown' });
	expect(() => report({ runs: [run] })).toThrow('Run 1: unexpected topology');
	expect(() => report({ runs: [attempt(), attempt()] })).toThrow('duplicate run');
});

test('failed, cancelled, docs and rescued runs never replace first successes', () => {
	const failed = attempt(2);
	failed.conclusion = 'failure';
	failed.jobs[6].conclusion = 'failure';
	failed.jobs[6].steps = [span('later', 25, 27, 'failure'), span('first', 7, 9, 'failure')];
	failed.latest = { run_attempt: 2, conclusion: 'success' };
	const cancelled = { ...attempt(3), conclusion: 'cancelled', jobs: [] };
	const docs = attempt(4);
	for (const job of docs.jobs.slice(1, -1)) job.conclusion = 'skipped';
	const unfinished = attempt(5);
	unfinished.conclusion = null;
	unfinished.jobs.at(-1).completed_at = null;
	const result = report({ runs: [attempt(1, 90), failed, cancelled, docs, unfinished] });
	expect(result.green).toMatchObject({ count: 1, median: 90, p90: 90 });
	expect(result.excluded).toEqual({
		failed: [2],
		cancelled: [3],
		docs: [4],
		reruns: [2],
		missingSummary: [3],
		unfinishedSummary: [5],
	});
	expect(result.attempts[1].firstFailure).toEqual({ job: backend, step: 'first', seconds: 9 });
	expect(result.latest).toEqual({ success: 3, cancelled: 1, unfinished: 1 });
	expect(report({ runs: [failed, { ...attempt(2), run_attempt: 2 }] }).green.count).toBe(0);
});

test('collector reads every first-attempt page and strips unrelated metadata', async () => {
	const ids = [49185183442, 49406268978];
	const rows = ids.map((id) => ({
		id,
		sha: 'a'.repeat(40),
		createdAt: at(0),
		status: 'completed',
		attempt: 2,
		conclusion: 'success',
	}));
	const client = {
		run: { list: async () => ({ items: rows, truncated: false }) },
		api: {
			rest: async ({ path, query }) => {
				if (path.endsWith('/workflows/build-check.yml/runs'))
					return { total_count: 2, workflow_runs: ids.map((id) => ({ id })) };
				const id = Number(path.split('/')[5]);
				if (path.endsWith('/attempts/1')) return { ...attempt(id), conclusion: 'failure' };
				if (!path.endsWith('/attempts/1/jobs')) throw new Error(path);
				const job = {
					...attempt().jobs[query.page - 1],
					run_id: id,
					run_attempt: 1,
					private: 'omit',
				};
				return { total_count: 2, jobs: [job] };
			},
		},
	};
	const { runs, manifest } = await collect(client);
	expect(runs.map((r) => r.id)).toEqual(ids);
	expect(runs[0].conclusion).toBe('failure');
	expect(runs[0].jobs.map((job) => job.id)).toEqual([1, 2]);
	expect(runs[0].jobs[0]).not.toHaveProperty('private');
	expect(manifest).toMatchObject({
		total_count: 2,
		enumerated_ids: ids,
		run_ids: ids,
		query: { created: '2026-12-14', first: ids[0], last: ids[1] },
	});
	expect(replay({ runs, manifest }).excluded.failed).toEqual(ids);
	expect(() => replay({ runs })).toThrow('Missing snapshot manifest');
	expect(() => replay({ manifest })).toThrow('Missing runs array');
	expect(() => replay({ runs, manifest: { ...manifest, enumerated_ids: null } })).toThrow(
		'enumeration',
	);
	for (const enumerated_ids of [
		[ids[0], ids[0]],
		[ids[0], 'bad'],
	]) {
		expect(() => replay({ runs, manifest: { ...manifest, enumerated_ids } })).toThrow(
			'enumeration',
		);
	}
	for (const id of ids) {
		expect(() =>
			replay({
				runs,
				manifest: { ...manifest, total_count: 1, enumerated_ids: [id], run_ids: [id] },
			}),
		).toThrow('window membership');
	}
	expect(() => replay({ runs, manifest: { ...manifest, total_count: 3 } })).toThrow('enumeration');
	expect(() =>
		replay({
			runs,
			manifest: { ...manifest, query: { ...manifest.query, created: '2026-12-13' } },
		}),
	).toThrow('query window');
	expect(() => replay({ runs, manifest: { ...manifest, run_ids: ids.slice(1) } })).toThrow(
		'window membership',
	);
	expect(() => replay({ runs: runs.slice(1), manifest })).toThrow('Missing run');
	expect(() => replay({ runs: [...runs, { ...runs[0], id: ids[0] + 1 }], manifest })).toThrow(
		'Unexpected run',
	);
	expect(() => replay({ runs: [...runs, runs[0]], manifest })).toThrow('Duplicate run');
	expect(() =>
		replay({ runs: [runs[0], { ...runs[1], conclusion: 'cancelled' }], manifest }),
	).toThrow('digest');
	client.run.list = async () => ({ items: [...rows].reverse(), truncated: false });
	await expect(collect(client)).rejects.toThrow('enumeration changed');
	client.run.list = async () => ({ items: rows, truncated: true });
	await expect(collect(client)).rejects.toThrow('Incomplete baseline window');
});

function sdkFor(run) {
	const ids = [49185183442, 49406268978];
	const rows = ids.map((id) => ({
		id,
		sha: run.head_sha,
		createdAt: run.created_at,
		status: 'completed',
		attempt: 1,
		conclusion: 'success',
	}));
	return {
		run: { list: async () => ({ items: rows, truncated: false }) },
		api: {
			rest: async ({ path }) => {
				if (path.endsWith('/runs')) return { total_count: ids.length, workflow_runs: rows };
				const id = Number(path.split('/')[5]);
				if (path.endsWith('/attempts/1')) return { ...run, id };
				if (!path.endsWith('/attempts/1/jobs')) throw new Error(path);
				return {
					total_count: run.jobs.length,
					jobs: run.jobs.map((job) => ({ ...job, run_id: id, run_attempt: 1 })),
				};
			},
		},
	};
}

test('every active workflow measurement is required before sealing and at replay', async () => {
	const run = attempt();
	run.jobs.find((job) => job.name === visual).conclusion = 'success';
	const sealed = await collect(sdkFor(run));
	expect(replay(sealed).green.count).toBe(2);
	let checked = 0;
	for (const job of run.jobs) {
		for (const name of requirements.get(job.name)) {
			const index = job.steps.findIndex((step) => step.name === name);
			const [step] = job.steps.splice(index, 1);
			await expect(collect(sdkFor(run))).rejects.toThrow(`missing step ${name}`);
			job.steps.splice(index, 0, step);
			const stored = sealed.runs[0].jobs.find((j) => j.name === job.name);
			const [removed] = stored.steps.splice(index, 1);
			sealed.manifest.sha256 = createHash('sha256')
				.update(JSON.stringify(sealed.runs))
				.digest('hex');
			expect(() => replay(sealed)).toThrow(`missing step ${name}`);
			stored.steps.splice(index, 0, removed);
			checked++;
		}
	}
	expect(checked).toBe(281);
});

test('collector refuses skipped, pending and untimed required steps', async () => {
	for (const patch of [{ conclusion: 'skipped' }, { conclusion: null }, { completed_at: null }]) {
		const run = attempt();
		Object.assign(
			run.jobs
				.find((j) => j.name === backend)
				.steps.find((s) => s.name === 'Backend typecheck (socket contract)'),
			patch,
		);
		await expect(collect(sdkFor(run))).rejects.toThrow('Backend typecheck (socket contract)');
	}
	const client = sdkFor(attempt());
	const rest = client.api.rest;
	client.api.rest = async (opts) =>
		opts.path.endsWith('/runs') ? { ...(await rest(opts)), total_count: 3 } : rest(opts);
	await expect(collect(client)).rejects.toThrow('enumeration changed');
});

test('the CLI emits metrics only for valid snapshots with a green first attempt', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pr-timing-'));
	const path = join(dir, 'snapshot.json');
	function invoke(...args) {
		const child = spawnSync([process.execPath, join(import.meta.dir, 'pr-timing.mjs'), ...args], {
			env: process.env,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 5000,
		});
		return { exit: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
	}
	try {
		expect(invoke()).toMatchObject({
			exit: 1,
			out: '',
			err: expect.stringContaining('Usage: bun scripts/ci/pr-timing.mjs'),
		});
		const snapshot = await collect(sdkFor(attempt()));
		writeFileSync(path, JSON.stringify(snapshot));
		const valid = invoke(path);
		expect(valid).toMatchObject({ exit: 0, err: '' });
		expect(JSON.parse(valid.out)).toEqual(replay(snapshot));
		const docs = await collect(sdkFor(hostedDocs()));
		writeFileSync(path, JSON.stringify(docs));
		const docsOnly = invoke(path);
		expect(docsOnly.exit).toBe(0);
		expect(JSON.parse(docsOnly.out)).toMatchObject({
			green: { count: 0 },
			excluded: { docs: [49185183442, 49406268978] },
		});
		for (const r of snapshot.runs) r.conclusion = 'cancelled';
		snapshot.manifest.sha256 = createHash('sha256')
			.update(JSON.stringify(snapshot.runs))
			.digest('hex');
		writeFileSync(path, JSON.stringify(snapshot));
		expect(invoke(path).exit).toBe(1);
		snapshot.runs.pop();
		writeFileSync(path, JSON.stringify(snapshot));
		expect(invoke(path)).toEqual({
			exit: 1,
			out: '',
			err: 'Invalid timing input: Missing run 49406268978\n',
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
