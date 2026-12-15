import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trials } from './pr-timing.mjs';
import { collect } from './trial-collect.mjs';
import { arms, fixture, origin, stamp } from './trial-fixture.mjs';
import { parity } from './trial-receipts.mjs';
import { images } from './trial-workflow.mjs';

const all = arms.map(fixture);
const pass = (record) => record.lanes['desktop-1'].passes[0];

test('complete rotation uses job start, not bootstrap or browser command start', () => {
	const { audit, result } = collect(all);
	expect(trials(result).winner).toBe('microsoft');
	expect(result.rotation.map((r) => r.arm)).toEqual(arms.slice(1));
	expect(audit[2].clocks['desktop-1'].preparation).toBe(60111);
	expect(audit[2].firstRelevantMs).toBe(150111);
	expect(audit[2].index).toBe(2);
	expect(audit[2].receipts).toEqual(
		Object.values(all[2].lanes).flatMap((lane) => lane.passes.map((p) => p.blobDigest)),
	);
	expect(audit[2].clocks['desktop-1'].init.to - audit[2].clocks['desktop-1'].init.from).toBe(27000);
	expect(result.rotation[1]).toMatchObject({ slowestMs: 60511, worstMs: 60511, totalMs: 352000 });
});

test('added retries, failures, flakes, missing skips and diagnostics disqualify only their arm', () => {
	const records = structuredClone(all);
	const p = pass(records[2]);
	p.results[0].outcome = 'flaky';
	p.results[0].attempts.push({ ...p.results[0].attempts[0], retry: 1 });
	p.results[0].attempts[0].status = 'failed';
	p.timings.push({ ...p.timings[0], retry: 1, start: p.started + 60, end: p.started + 100 });
	records[4].run.artifacts.pop();
	const skip = pass(records[9]);
	skip.results[0].outcome = 'skipped';
	skip.results[0].attempts[0].status = 'skipped';
	skip.timings[0].expectedStatus = 'skipped';
	const { result } = collect(records);
	expect(result.rotation[1]).toMatchObject({ addedRetries: 1, addedFailures: 1, addedFlakes: 1 });
	expect(result.rotation[8].slowestMs).toBe(63111);
	expect(trials(result).arms.microsoft.reasons).toEqual([
		'run 103: eligibility',
		'run 103: addedRetries',
		'run 103: addedFailures',
		'run 103: addedFlakes',
		'run 105: diagnostics',
		'run 110: skips',
		'run 110: eligibility',
	]);
});

// Give every arm the same recovery. Only run 103 gets the variant history.
function recovery(history, variant = history) {
	const records = structuredClone(all);
	for (const [index, record] of records.entries()) {
		const p = pass(record);
		const row = p.results[0];
		const first = p.timings[0];
		const sequence = [...(index === 2 ? variant : history), ['passed']];
		row.outcome = 'flaky';
		row.attempts = sequence.map(([status, , reason = null], retry) => ({
			...row.attempts[0],
			status,
			reason,
			retry,
		}));
		p.timings = sequence.map(([, expectedStatus = 'passed'], retry) => ({
			...first,
			expectedStatus,
			retry,
			start: first.start + 100 * retry,
			end: first.end + 100 * retry,
		}));
	}
	// Break fixture aliases as in separate lane and merged JSON files.
	return JSON.parse(JSON.stringify(records));
}

const timeout = ['timedOut'];
const changed = ['timedOut', 'failed'];
const skip = ['skipped', 'skipped', 'offline'];

test('identical recovered attempts still qualify despite different clocks and plans', () => {
	const { result } = collect(recovery([timeout]));
	expect(result.rotation[1].eligibility).toBe(result.native.eligibility);
	expect(trials(result).arms.microsoft.qualified).toBe(true);
});

for (const [label, native, variant] of [
	['first timeout expectation', [timeout], [changed]],
	['middle expectation', [timeout, timeout], [timeout, changed]],
	['nonfinal skip reason', [skip], [['skipped', 'skipped', 'busy']]],
	['bare skip versus deferral', [['skipped', 'skipped']], [['skipped']]],
	['extra retry', [timeout], [timeout, timeout]],
	['missing retry', [timeout, timeout], [timeout]],
	['failure class', [timeout], [['failed']]],
	['attempt order', [timeout, changed], [changed, timeout]],
]) {
	test(`eligibility disqualifies changed ${label} despite identical last success`, () => {
		const { result } = collect(recovery(native, variant));
		expect(result.rotation[1].eligibility).not.toBe(result.native.eligibility);
		const { arms } = trials(result);
		expect(arms.microsoft.reasons).toContain('run 103: eligibility');
		expect(arms.microsoft.qualified).toBe(false);
		expect(arms.chialab.qualified).toBe(true);
	});
}

test('eligibility detects a changed outcome even when the added flake count is zero', () => {
	const records = recovery([timeout]);
	pass(records[2]).results[0].outcome = 'expected';
	records[2].merged.results[0].outcome = 'expected';
	const { result } = collect(records);
	expect(trials(result).arms.microsoft.reasons).toEqual(['run 103: eligibility']);
});

test('eligibility includes the terminal result after two identical timeouts', () => {
	const records = recovery([timeout, timeout]);
	const p = pass(records[2]);
	p.timings[2].expectedStatus = 'failed';
	p.results[0].attempts[2].status = 'failed';
	records[2].merged.results[0].attempts[2].status = 'failed';
	expect(trials(collect(records).result).arms.microsoft.reasons).toEqual(['run 103: eligibility']);
});

test('eligibility binds declarations and terminal expectations to project and case', () => {
	const eligibility = (rows) => {
		const tests = rows.map(([project, id, expectedStatus, worker]) => ({
			row: { project, id, expectedStatus, outcome: 'expected' },
			attempts: [{ expectedStatus: worker, status: 'passed', reason: null, retry: 0 }],
		}));
		const merged = { version: 1, status: 'passed', results: tests.map((t) => t.row) };
		return parity(tests, merged).digests.eligibility;
	};
	const desktop = ['desktop', 'a', 'passed', 'passed'];
	const mobile = ['mobile', 'a', 'passed', 'failed'];
	const other = ['desktop', 'b', 'failed', 'passed'];
	const reference = eligibility([desktop, mobile, other]);
	expect(eligibility([other, mobile, desktop])).toBe(reference);
	expect(eligibility([desktop, [...mobile.slice(0, 3), 'passed'], other])).not.toBe(reference);
	expect(eligibility([desktop, mobile, ['desktop', 'b', 'passed', 'passed']])).not.toBe(reference);
	expect(
		eligibility([['mobile', ...desktop.slice(1)], ['desktop', ...mobile.slice(1)], other]),
	).not.toBe(reference);
	expect(
		eligibility([
			['desktop', 'b', 'passed', 'passed'],
			mobile,
			['desktop', 'a', 'failed', 'passed'],
		]),
	).not.toBe(reference);
});

test('a recovered failure on a different case is an addition even at equal retry counts', () => {
	const records = structuredClone(all);
	for (const [index, record] of records.entries()) {
		const p = index === 3 ? record.lanes['mobile-2'].passes[0] : pass(record);
		const row = p.results[0];
		row.outcome = 'flaky';
		row.attempts.push({ ...row.attempts[0], retry: 1 });
		row.attempts[0].status = 'failed';
		p.timings.push({ ...p.timings[0], retry: 1, start: p.started + 60, end: p.started + 100 });
	}
	const { result } = collect(records);
	expect(result.rotation[2]).toMatchObject({ addedRetries: 1, addedFailures: 1, addedFlakes: 1 });
	expect(result.rotation[1]).toMatchObject({ addedRetries: 0, addedFailures: 0, addedFlakes: 0 });
});

for (const [label, breakRun] of Object.entries({
	overlap: (r) => {
		r[1].run.created_at = stamp(origin + 400000);
	},
	duplicate: (r) => {
		r[1].run.jobs[3].id = r[1].run.jobs[2].id;
	},
	step: (r) => {
		r[2].run.jobs[1].steps.splice(2, 1);
	},
	timing: (r) => {
		pass(r[2]).timings[0].end = pass(r[2]).finished + 1;
	},
	status: (r) => {
		pass(r[1]).results[0].attempts[0].ended = false;
	},
	blob: (r) => {
		pass(r[2]).blobDigest = 'invalid';
	},
	missing: (r) => r.pop(),
	partial: (r) => r[2].run.jobs.pop(),
	rerun: (r) => {
		r[9].run.run_attempt = 2;
	},
	rotation: (r) => {
		r[2] = fixture('chialab', 2);
	},
	omission: (r) => {
		r[8].run.run_number++;
	},
	workflow: (r) => {
		r[1].meta.workflow = 'e'.repeat(64);
	},
	tree: (r) => {
		r[3].meta.appTree = 'b'.repeat(40);
	},
	pull: (r) => {
		r[2].run.jobs[2].pull.image = images.chialab;
	},
	receipt: (r) => r[1].merged.results.pop(),
	plan: (r) => {
		r[7].lanes['desktop-2'].planDigest = 'a'.repeat(64);
	},
	start: (r) => {
		pass(r[3]).timings[0].start = pass(r[3]).started - 1;
	},
	failure: (r) => {
		r[4].run.conclusion = 'failure';
	},
	parity: (r) => r[1].run.artifacts.pop(),
})) {
	test(`reject ${label} instead of selecting from partial evidence`, () => {
		const records = structuredClone(all);
		breakRun(records);
		expect(() => collect(records)).toThrow();
	});
}

test('CLI reads extracted artifacts, writes separate audit and refuses garbage with empty stdout', () => {
	const dir = mkdtempSync(join(tmpdir(), 'trial-data-'));
	const write = (path, value) => writeFileSync(`${dir}/${path}`, JSON.stringify(value));
	const cli = () =>
		spawnSync(process.execPath, ['scripts/ci/trial-collect.mjs', dir, `${dir}/audit.json`], {
			encoding: 'utf8',
			timeout: 5000,
		});
	try {
		writeFileSync(`${dir}/runs.json`, 'garbage');
		const bad = cli();
		expect([bad.status, bad.stdout]).toEqual([1, '']);
		write(
			'runs.json',
			all.map(({ run }) => run),
		);
		for (const { run, meta, expected, merged, lanes } of all) {
			const root = `trial-${run.id}-1`;
			for (const [key, lane] of Object.entries(lanes)) {
				mkdirSync(`${dir}/${root}/verified/${key}`, { recursive: true });
				write(`${root}/verified/${key}/lane.json`, lane);
			}
			write(`${root}/trial.json`, meta);
			write(`${root}/verified/merged.json`, merged);
			write(`${root}/EXPECTED.json`, expected);
		}
		const good = cli();
		expect(good.stderr).toBe('');
		expect(good.status).toBe(0);
		expect(trials(JSON.parse(good.stdout)).winner).toBe('microsoft');
		expect(JSON.parse(readFileSync(`${dir}/audit.json`, 'utf8')).map((x) => x.id)).toEqual(
			all.map((x) => x.run.id),
		);
	} finally {
		rmSync(dir, { recursive: true });
	}
});
