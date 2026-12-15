import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { calibrate, impact, plan, replay, shadow } from './e2e-plan.mjs';
import { census } from './e2e-receipts.mjs';

const hash = (s) => createHash('sha256').update(s).digest('hex');
const fp = { lockDigest: hash('lock'), configDigest: hash('config') };
const run = { ...fp, sha: 'a'.repeat(40), runId: '42', attempt: '1' };
const spec = (name) => `apps/frontend/tests/e2e/${name}.spec.ts`;
const wifi = 'apps/frontend/src/lib/getWiFiSignal.ts';
const pr = { event: 'pull_request', count: '1' };
const costs = {
	version: 1,
	...fp,
	sources: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
	a11yMs: 20,
	projects: Object.fromEntries(
		['desktop', 'mobile'].map((p) => [
			p,
			[
				['auth', 100, 2],
				['audio', 80, 1],
				['camera', 60, 1],
				['network', 40, 1],
				['settings', 20, 1],
				['wifi', 20, 1],
				['obsolete', 30, 1],
			].map(([name, ms, count]) => ({ file: spec(name), ms, count })),
		]),
	),
};
function listed(
	project = 'desktop',
	names = ['wifi', 'new', 'settings', 'network', 'camera', 'audio', 'auth', 'auth', 'new'],
) {
	return census(
		run,
		project,
		names.map((name, i) => ({
			project,
			file: spec(name),
			id: String(i),
			titles: [name === 'auth' ? 'Remember-me' : 'other', String(i)],
			repeatEachIndex: 0,
			expectedStatus: 'passed',
		})),
	);
}
const ids = (l) => [...l.priority, ...l.remainder].sort();
test('charge desktop one four times wall, seed every lane, break file and lane ties, keep Remember-me together', () => {
	const data = listed();
	const result = plan(data, costs, [wifi]);
	expect(result.version).toBe(1);
	expect(result.censusDigest).toBe(data.censusDigest);
	expect(result.mode).toBe('balanced');
	expect(result.predicted).toEqual([spec('wifi')]);
	// Median per-case cost is 40. New has two cases and ties audio.
	expect(result.lanes.map((l) => [l.shard, l.a11y, l.workerMs, l.priority, l.remainder])).toEqual([
		[1, true, 120, [], ['3']],
		[2, false, 100, [], ['6', '7']],
		[3, false, 100, ['0'], ['5']],
		[4, false, 80, [], ['1', '8']],
		[5, false, 80, [], ['4', '2']],
	]);
	expect(result.lanes.flatMap(ids).sort()).toEqual(data.tests.map((t) => t.id));
	expect(result.planDigest).toMatch(/^[a-f0-9]{64}$/);
	// Fixed v1 wire vector, computed from the hand-assigned lanes above.
	expect(result.planDigest).toBe(
		'f5771080d51669e2d9ca2df55fdf3102c94e9566c2b27377af9c23cbff37b6c9',
	);
});
test('all lanes derive the same digest from permuted inputs; even non-placement changes are bound', () => {
	const data = listed();
	const paths = [wifi, 'apps/backend/src/modules/audio.ts'];
	const a = plan(data, costs, paths);
	const b = structuredClone(costs);
	b.projects.desktop.reverse();
	b.sources.reverse();
	expect(plan({ ...data, tests: data.tests.toReversed() }, b, paths.toReversed())).toEqual(a);
	const small = listed('desktop', ['auth']);
	expect(plan(small, b)).toEqual(plan(small, costs));
	const repriced = structuredClone(costs);
	repriced.projects.desktop.at(-1).ms = 31;
	const tests = structuredClone(data.tests);
	tests[0].expectedStatus = 'skipped';
	for (const other of [
		plan(data, repriced, paths),
		plan(data, costs, [...paths, 'apps/frontend/src/wifi.ts']),
		plan(census(run, 'desktop', tests), costs, paths),
	]) {
		expect(other.planDigest).not.toBe(a.planDigest);
	}
});
test('mobile uses three independent lanes, without any a11y; priority never moves a case between lanes', () => {
	const data = listed('mobile');
	const plain = plan(data, costs);
	// At 120/140/120 the last 20 goes to lane one, not lane three.
	expect(plain.lanes.map((l) => [l.shard, l.a11y, l.workerMs])).toEqual([
		[1, false, 140],
		[2, false, 140],
		[3, false, 120],
	]);
	expect(plan(data, costs, [wifi, spec('network')]).lanes.map(ids)).toEqual(plain.lanes.map(ids));
});
test('invalid census is never repaired with history', () => {
	const a = listed();
	for (const bad of [
		{ version: 2 },
		{ censusDigest: 'stale' },
		{ tests: a.tests.slice(1) },
		{ tests: [...a.tests, a.tests[0]] },
		{ project: 'other' },
	])
		expect(() => plan({ ...a, ...bad }, costs)).toThrow();
});
test('native is a project decision with a reason and one desktop access lane', () => {
	for (const [input, why] of [
		[undefined, 'missing'],
		[{}, 'invalid'],
		[{ ...costs, version: 0 }, 'version'],
		[{ ...costs, lockDigest: hash('old') }, 'fingerprint'],
		[{ ...costs, configDigest: hash('old') }, 'fingerprint'],
	]) {
		const a = plan(listed(), input, [wifi]);
		expect([a.mode, a.reason, a.lanes.map((l) => l.a11y), a.predicted]).toEqual([
			'native',
			why,
			[true, false, false, false, false],
			null,
		]);
		expect(a.planDigest).toMatch(/^[a-f0-9]{64}$/);
	}
	expect(plan(listed('desktop', ['a', 'b', 'c', 'd', 'd']), costs).reason).toBe('groups');
	expect(plan(listed('desktop', ['a', 'b', 'c', 'd', 'e']), costs).mode).toBe('balanced');
});

test('whole tokens, casing, exact eligible file and union, never substrings or parent directories', () => {
	const names = [
		'wifi-panel',
		'wifi2',
		'getAudio',
		'network',
		'CameraStatus',
		'AUTH-login',
		'SETTINGS',
		'authentic',
		'camera/unrelated',
		'strange',
	];
	const data = listed('mobile', names);
	const paths = [
		wifi,
		'apps/backend/src/AudioNetwork_CAMera.ts',
		'apps/frontend/src/camera/auth-settings.ts',
		spec('strange'),
	];
	expect(plan(data, costs, paths).predicted).toEqual(
		[0, 2, 3, 4, 5, 6, 9].map((i) => spec(names[i])).sort(),
	);
	for (const path of [
		'packages/rpc/wifi.ts',
		'apps/frontend/tests/e2e/fixtures/wifi.ts',
		'apps/backend/src/helpers/wifi.ts',
		'apps/frontend/src/wifi.config.ts',
		'bun.lock',
		'.github/workflows/audio.yml',
		'apps/frontend/src/authentic.ts',
		spec('missing'),
		'apps/frontend/src/unknown.ts',
	]) {
		const a = plan(data, costs, [wifi, path]);
		expect(a.predicted).toBeNull();
		expect(a.lanes).toEqual(plan(data, costs).lanes);
	}
});
test('impact rejects missing, ambiguous or truncated inputs and uses bytes not characters', () => {
	const payload = JSON.stringify([wifi]);
	expect(impact(payload, pr)).toEqual([wifi]);
	for (const input of [
		undefined,
		'',
		'bad',
		'[null]',
		'{}',
		'[]',
		'[1]',
		'[""]',
		'["../wifi"]',
		JSON.stringify([{ filename: wifi, status: 'renamed' }]),
	])
		expect(impact(input, pr)).toBeNull();
	for (const patch of [
		{ event: 'push' },
		{ count: '2' },
		{ count: undefined },
		{ truncated: true },
		{ ambiguous: true },
	])
		expect(impact(payload, { ...pr, ...patch })).toBeNull();
	const full = JSON.stringify(['é'.repeat(16382)]);
	expect(impact(full, pr)).toEqual(JSON.parse(full));
	expect(impact(`${full} `, pr)).toBeNull();
});
test('report unexpected attempts including a recovered failure and a retry failure, unknown is not a hit', () => {
	const a = plan(listed(), costs, [wifi]);
	const rows = [
		['0', 'failed', 'passed'],
		['3', 'passed', 'timedOut'],
		['6', 'skipped'],
	].map(([id, ...statuses]) => ({
		id,
		project: 'desktop',
		expectedStatus: 'passed',
		attempts: statuses.map((status, retry) => ({ started: true, status, retry })),
	}));
	const report = shadow(a, rows);
	expect(report).toEqual({
		project: 'desktop',
		predicted: [spec('wifi')],
		starts: [
			['0', 0],
			['0', 1],
			['3', 0],
			['3', 1],
			['6', 0],
		],
		failures: [
			['0', 0],
			['3', 1],
		],
		hits: [['0', 0]],
		misses: [['3', 1]],
	});
	expect(shadow(plan(listed(), costs), rows)).toEqual({
		...report,
		predicted: null,
		hits: [],
		misses: [],
	});
});

function history(start, n) {
	const runs = Array.from({ length: n }, (_, i) => ({
		id: start + i,
		run_attempt: 1,
		conclusion: 'success',
		event: 'pull_request',
		a11yMs: 1 + i,
		lanes: Array.from({ length: 8 }, (_, j) => {
			const project = j < 5 ? 'desktop' : 'mobile';
			const shard = j < 5 ? j + 1 : j - 4;
			const names = shard === 1 ? ['audio', 'auth', 'auth', 'camera'] : [`file${shard}`];
			return {
				project,
				shard,
				total: j < 5 ? 5 : 3,
				workers: 4,
				tests: names.map((name, k) => ({
					id: `${j}/${k}`,
					file: spec(name),
					durations: [shard === 1 ? 100 + i : 10, 9000],
				})),
			};
		}),
	}));
	return seal(runs);
}
function seal(runs) {
	return { runs, manifest: { ...fp, sha256: hash(JSON.stringify(runs)) } };
}
test('sum within each run before median, ignore retries, and cost projects independently', () => {
	const { runs } = history(1, 10);
	for (const t of runs) t.lanes[5].tests[1].durations[0] = 0;
	const a = calibrate(seal(runs.toReversed()), fp);
	expect(a.sources).toEqual(costs.sources);
	expect(a.a11yMs).toBe(5.5);
	expect(a.projects.desktop.find((t) => t.file === spec('auth'))).toEqual({
		file: spec('auth'),
		ms: 209,
		count: 2,
	});
	expect(a.projects.mobile.find((t) => t.file === spec('auth')).ms).toBe(104.5);
});
test('reject overlapping or insufficient samples; score observed first attempts on the fixed plan, not a hindsight fit', () => {
	const a = calibrate(history(1, 10), fp);
	expect(() => calibrate(history(1, 9), fp)).toThrow();
	expect(() => replay(history(10, 5), a)).toThrow(/overlap/);
	expect(() => replay(history(11, 4), a)).toThrow();
	const b = replay(history(11, 5), a);
	expect(b.original).toEqual({ median: 105, p90: 109 });
	expect(b.balanced.median).toBeLessThan(b.original.median);
	expect(b.balanced.p90).toBeLessThanOrEqual(b.original.p90);
	expect(b.balanced).toEqual({ median: 51, p90: 52 });
	expect(b.improved).toBe(true);
});

test('each topic reaches only matching basenames and direct specs bypass topic expansion', () => {
	const data = listed('desktop', [
		'wifi',
		'wi-fi-site',
		'audio',
		'network',
		'camera',
		'auth',
		'settings',
		'authentication',
		'other/authentic',
	]);
	for (const [part, indices] of [
		['Wi-Fi', [0, 1]],
		['WiFi', [0, 1]],
		['AUDIOView', [2]],
		['getNetwork', [3]],
		['CAMERA', [4]],
		['rpc_auth', [5]],
		['settings', [6]],
	]) {
		const a = plan(data, costs, [`apps/backend/src/${part}.ts`]);
		expect(a.lanes.flatMap((l) => l.priority).sort()).toEqual(indices.map(String));
	}
	expect(plan(data, costs, [spec('wifi')]).predicted).toEqual([spec('wifi')]);
	for (const token of ['common', 'shared', 'fixtures', 'helpers', 'lock', 'config']) {
		expect(plan(data, costs, [`apps/frontend/src/${token}/wifi.ts`]).predicted).toBeNull();
	}
	expect(plan(listed('mobile', ['a', 'b', 'c']), costs, [wifi]).predicted).toBeNull();
});
test('broad input retains every ID and rejects malformed relative paths', () => {
	for (const path of ['a\\b', 'x\0y', 'x//y', '/wifi', 'wifi/', 'a/./b', 'a/../b']) {
		expect(impact(JSON.stringify([path]), pr)).toBeNull();
	}
	const paths = [wifi, 'apps/backend/src/audio.ts'];
	expect(impact(JSON.stringify(paths), { ...pr, count: '2' })).toEqual(paths.toSorted());
	const data = listed();
	const plain = plan(data, costs);
	expect(plain.lanes.flatMap(ids).sort()).toEqual(data.tests.map((t) => t.id));
	for (const bad of [false, {}, [1], [], ['a'.repeat(32768)], ['apps/frontend/src/../wifi.ts']]) {
		expect(plan(data, costs, bad)).toEqual(plain);
	}
});
test('history corruption selects native for all lanes, never partial groups', () => {
	const data = listed();
	for (const mutate of [
		(c) => {
			c.projects = null;
		},
		(c) => {
			c.projects.extra = [];
		},
		(c) => {
			c.projects.desktop = null;
		},
		(c) => {
			c.projects.mobile = [];
		},
		(c) => {
			c.sources = null;
		},
		(c) => {
			c.sources.pop();
		},
		(c) => {
			c.sources.push(11);
		},
		(c) => {
			c.sources.push(10);
		},
		(c) => {
			c.sources[1] = 1;
		},
		(c) => {
			c.sources[0] = 0;
		},
		(c) => {
			c.sources[0] = 1.2;
		},
		(c) => {
			c.sources[0] = '1';
		},
		(c) => {
			c.extra = true;
		},
		(c) => {
			c.projects.mobile.push(c.projects.mobile[0]);
		},
		(c) => {
			c.projects.desktop[0] = null;
		},
		(c) => {
			for (const t of c.projects.mobile) t.ms = 0;
		},
		...[0, -1, 0.1, 86400001, '1'].map((v) => (c) => {
			c.a11yMs = v;
		}),
		...[
			{ extra: 1 },
			{ ms: -1 },
			{ ms: 86400001 },
			{ ms: '5' },
			{ ms: 0.2 },
			{ count: 0 },
			{ count: 1.5 },
			{ count: '2' },
			{ file: 'x.spec.ts' },
			{ file: spec('../outside') },
			{ file: spec('bad').slice(0, -1) },
		].map((patch) => (c) => Object.assign(c.projects.desktop[0], patch)),
	]) {
		const bad = structuredClone(costs);
		mutate(bad);
		const a = plan(data, bad, [wifi]);
		expect([a.reason, a.mode, a.lanes.flatMap(ids)]).toEqual(['invalid', 'native', []]);
	}
	const ok = structuredClone(costs);
	ok.a11yMs = 86400000;
	ok.projects.desktop[0].ms = 0;
	ok.projects.desktop[1].ms = 86400000;
	expect(plan(data, ok).lanes.map((l) => l.workerMs)).toEqual([345600020, 86400000, 60, 60, 60]);
});
test('one millisecond of measured work is sufficient; a tie uses the ordinary file order', () => {
	const a = structuredClone(costs);
	for (const row of a.projects.desktop) row.ms = 1;
	expect(plan(listed(), a).mode).toBe('balanced');
});
test('directly changed serial files keep all repeats and static skips in a single priority pass', () => {
	const data = listed('mobile', ['auth', 'auth', 'auth', 'other', 'extra']);
	data.tests[1].repeatEachIndex = 1;
	data.tests[1].expectedStatus = 'skipped';
	const a = plan(census(run, 'mobile', data.tests), costs, [spec('auth')]);
	expect(a.lanes.map((l) => l.priority)).toEqual([['0', '1', '2'], [], []]);
	expect(a.lanes.flatMap((l) => l.remainder).sort()).toEqual(['3', '4']);
});
test('shadow records only real starts, preserves failure retries and excludes expected failures', () => {
	const a = plan(listed(), costs, [wifi]);
	const rows = [
		{
			project: 'desktop',
			id: '3',
			expectedStatus: 'failed',
			attempts: [
				{ retry: 0, status: 'failed', started: true },
				{ retry: 1, status: 'passed', started: true },
				{ retry: 2, status: 'interrupted', started: false },
			],
		},
	];
	expect(shadow(a, rows)).toEqual({
		project: 'desktop',
		predicted: [spec('wifi')],
		starts: [
			['3', 0],
			['3', 1],
		],
		failures: [
			['3', 1],
			['3', 2],
		],
		misses: [
			['3', 1],
			['3', 2],
		],
		hits: [],
	});
	expect(() => shadow({ ...a, project: 'mobile' }, rows)).toThrow();
});
test('sealed history requires exactly eight complete four-worker lanes and valid attempts', () => {
	for (const patch of [
		{ event: 'push' },
		{ id: 2 },
		{ id: 0 },
		{ run_attempt: 2 },
		{ conclusion: 'failure' },
		{ a11yMs: 0 },
		{ a11yMs: 86400001 },
		{ lanes: null },
	]) {
		const { runs } = history(1, 10);
		Object.assign(runs[0], patch);
		expect(() => calibrate(seal(runs), fp)).toThrow();
	}
	for (const mutate of [
		(lanes) => lanes.pop(),
		(lanes) => lanes.push({ ...lanes[0] }),
		(lanes) => {
			lanes[1] = lanes[0];
		},
		...[
			{ shard: 0 },
			{ shard: 1.5 },
			{ shard: 6 },
			{ project: 'dev', total: 1 },
			{ workers: 3 },
			{ total: 4 },
			{ tests: [] },
			{ tests: null },
		].map((p) => (l) => Object.assign(l[0], p)),
		...[
			{ id: '1/0' },
			{ id: ' ' },
			{ id: 1 },
			{ file: 'other' },
			{ durations: [] },
			{ durations: null },
			{ durations: [1, 1, 1, 1] },
			{ durations: [0, -1] },
			{ durations: [1.1] },
			{ durations: [86400001] },
		].map((p) => (l) => Object.assign(l[0].tests[0], p)),
	]) {
		const { runs } = history(1, 10);
		mutate(runs[0].lanes);
		expect(() => calibrate(seal(runs), fp)).toThrow();
	}
	const input = history(1, 10);
	for (const key of Object.keys(fp)) {
		expect(() => calibrate(input, { ...fp, [key]: hash('stale') })).toThrow(/incompatible/);
		for (const bad of ['abc', Array(1).fill(fp[key])]) {
			expect(() =>
				calibrate({ ...input, manifest: { ...input.manifest, [key]: bad } }, { ...fp, [key]: bad }),
			).toThrow(/incompatible/);
		}
	}
	input.runs[0].lanes[0].tests[0].durations[0] = 5;
	expect(() => calibrate(input, fp)).toThrow(/digest/);
});
test('aggregate native split files before median and use newest eligible count, including zero-cost files', () => {
	const { runs } = history(1, 10);
	for (const [i, row] of runs.entries()) {
		row.lanes[1].tests[0].file = spec('audio');
		row.lanes[1].tests[0].durations = [i === 0 ? 86400000 : 109 - i, 0, 2];
		row.lanes[2].tests[0].durations = [0];
	}
	runs[9].lanes[2].tests.push({ id: 'more', file: spec('audio'), durations: [8] });
	const a = calibrate(seal(runs.toReversed()), fp);
	expect(a.projects.desktop).toEqual([
		{ file: spec('audio'), count: 3, ms: 209 },
		{ file: spec('auth'), count: 2, ms: 209 },
		{ file: spec('camera'), count: 1, ms: 104.5 },
		{ file: spec('file3'), count: 1, ms: 0 },
		{ file: spec('file4'), count: 1, ms: 10 },
		{ file: spec('file5'), count: 1, ms: 10 },
	]);
	expect(
		plan(listed('desktop', ['auth', 'audio', 'file3', 'camera', 'new']), a).lanes.map(
			(l) => l.workerMs,
		),
	).toEqual([22, 209, 209, 104.5, (10 + 209 / 3) / 2]);
});
test('replay rejects native fallback, mixed samples, and a p90 loss even with four faster runs', () => {
	const a = calibrate(history(1, 10), fp);
	const { runs } = history(11, 5);
	runs[4].lanes[6].tests[0].durations = [1000];
	const result = replay(seal(runs.toReversed()), a);
	expect(result.scores.at(-1)).toEqual({ id: 15, original: 250, balanced: 276 });
	expect(result.improved).toBe(false);
	expect(() => replay(seal(runs), { ...a, version: 2 })).toThrow(/native/);
	runs[2].id = 8;
	expect(() => replay(seal(runs), a)).toThrow(/overlap/);
});
test('snapshot shape and identity faults are rejected at ingestion, not by downstream calculations', () => {
	for (const [mutate, reason] of [
		[
			(r) => {
				r[0].id = 2;
			},
			/run identity/,
		],
		[
			(r) => {
				r[0].id = -1;
			},
			/run identity/,
		],
		[
			(r) => {
				r[0].lanes[1].shard = 1;
			},
			/lane identity/,
		],
		[
			(r) => {
				r[0].lanes[1].tests[0].file = 'other';
			},
			/test identity/,
		],
		[
			(r) => {
				r[0].lanes[1].tests[0].id = 123;
			},
			/test identity/,
		],
		[
			(r) => {
				r[0].lanes[1].tests[0].durations = { length: 1 };
			},
			/attempt durations/,
		],
		[
			(r) => {
				r[0].lanes[1].tests = { length: 1 };
			},
			/empty lane/,
		],
		[
			(r) => {
				r[0].lanes = { length: 8 };
			},
			/lane count/,
		],
	]) {
		const { runs } = history(1, 10);
		mutate(runs);
		expect(() => calibrate(seal(runs), fp)).toThrow(reason);
	}
	expect(() => calibrate(seal({ length: 10 }), fp)).toThrow(/incomplete cohort/);
});
test('asymmetric samples use the two middle values and canonical file order', () => {
	const { runs } = history(1, 10);
	for (const [i, r] of runs.entries()) {
		r.a11yMs = [86400000, 10, 70, 30, 80, 20, 40, 5, 60, 1][i];
		r.lanes[0].tests.reverse();
	}
	const a = calibrate(seal(runs), fp);
	expect(a.a11yMs).toBe(35);
	expect(a.projects.desktop[0]).toEqual({ file: spec('audio'), ms: 104.5, count: 1 });
	const val = history(11, 5).runs;
	for (const [i, r] of val.entries()) r.a11yMs = [50, 100, 120, 300, 400][i];
	const b = replay(seal(val), a);
	expect(b.original).toEqual({ median: 222, p90: 504 });
	expect(b.balanced).toEqual({ median: 122.5, p90: 402.5 });
});
test('accessibility and file counts affect digests even when lane membership does not', () => {
	const data = listed('mobile');
	const a = structuredClone(costs);
	a.projects.desktop[0].count++;
	const original = plan(data, costs);
	expect(plan(data, a).planDigest).not.toBe(original.planDigest);
	expect(plan(data, { ...costs, a11yMs: 5 }).planDigest).not.toBe(original.planDigest);
	const stale = { ...data, run: { ...run, lockDigest: hash('changed') } };
	expect(plan(data).planDigest).not.toBe(plan(stale).planDigest);
	for (const key of ['helper', 'fixture'])
		expect(plan(data, costs, [`apps/backend/src/${key}/audio.ts`]).predicted).toBeNull();
});
test('median must improve strictly; p90 can tie but cannot rise by a quarter millisecond', () => {
	const a = calibrate(history(1, 10), fp);
	const { runs } = history(11, 5);
	for (const [value, improved] of [
		[416, true],
		[417, false],
	]) {
		runs[4].lanes[3].tests[0].durations = [value];
		const result = replay(seal(runs), a);
		expect(result.balanced.p90).toBe(5 + value / 4);
		expect(result.improved).toBe(improved);
	}
	// Lane four shares a balanced lane with two 10 ms cases.
	for (const [i, row] of runs.entries()) row.lanes[3].tests[0].durations = [384 + 8 * i];
	const tie = replay(seal(runs), a);
	expect(tie.balanced).toEqual({ median: 105, p90: 109 });
	expect(tie.improved).toBe(false);
});
test('every original lane can set the maximum, with no mobile or second desktop access charge', () => {
	const a = calibrate(history(1, 10), fp);
	for (let lane = 0; lane < 8; lane++) {
		const { runs } = history(11, 5);
		runs[4].lanes[lane].tests[0].durations = [1000];
		const result = replay(seal(runs), a);
		expect(result.original.p90).toBe([333, 250, 250, 250, 250, 328, 250, 250][lane]);
	}
});
test('reject duplicate path data, but retain both known names; shadow input stays literal', () => {
	const vars = { ...pr, count: '2' };
	expect(impact(JSON.stringify([wifi, wifi]), vars)).toBeNull();
	const old = 'apps/backend/src/network.ts';
	const paths = impact(JSON.stringify([wifi, old]), vars);
	expect(plan(listed(), costs, paths).predicted).toEqual([spec('network'), spec('wifi')]);
	const hostile = '$(false) "quoted"\nsecond=value';
	const data = listed('mobile', [hostile, 'wifi', 'network']);
	expect(plan(data, costs, [spec(hostile)]).predicted).toEqual([spec(hostile)]);
});
test('file cost and priority remain project local even with common file names', () => {
	const a = structuredClone(costs);
	a.projects.mobile[0].ms = 2000;
	expect(plan(listed('mobile'), a).lanes[0].workerMs).toBe(2000);
	const desktop = plan(listed(), a);
	expect(desktop.lanes).toEqual(plan(listed(), costs).lanes);
	expect(desktop.planDigest).not.toBe(plan(listed(), costs).planDigest);
	const b = structuredClone(costs);
	b.sources[9] = 11;
	expect(plan(listed(), b).planDigest).not.toBe(plan(listed(), costs).planDigest);
	expect(plan(listed(), { ...b, version: 2 }).planDigest).not.toBe(
		plan(listed(), { ...costs, version: 2 }).planDigest,
	);
});
test('reject unusable calibration even when the cohort digest matches', () => {
	const { runs } = history(1, 10);
	for (const row of runs) for (const l of row.lanes) for (const t of l.tests) t.durations = [0];
	expect(() => calibrate(seal(runs), fp)).toThrow(/invalid calibration/);
});
function sandbox(fn) {
	mkdirSync('.ci-evidence', { recursive: true });
	const cwd = mkdtempSync('.ci-evidence/plan-test-');
	const save = (p, text) => writeFileSync(join(cwd, p), text);
	const invoke = (args, vars = {}) =>
		spawnSync(process.execPath, [join(import.meta.dirname, 'e2e-plan.mjs'), ...args], {
			cwd,
			timeout: 5000,
			encoding: 'utf8',
			env: { GITHUB_EVENT_NAME: 'pull_request', ...vars },
		});
	try {
		for (const folder of ['apps/frontend', 'scripts/ci', 'data'])
			mkdirSync(join(cwd, folder), { recursive: true });
		save('bun.lock', 'lock');
		save('apps/frontend/playwright.config.ts', 'config');
		return fn(save, invoke, cwd);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}
function success(child) {
	expect([child.status, child.stderr]).toEqual([0, '']);
	return JSON.parse(child.stdout);
}
function refuses(child) {
	expect([child.status, child.stdout]).toEqual([1, '']);
	expect(child.stderr).toContain('E2E planner:');
}
test('import is silent and has no CLI exit effect', () => {
	const file = join(import.meta.dirname, 'e2e-plan.mjs');
	const child = spawnSync(process.execPath, ['-e', `await import(${JSON.stringify(file)})`], {
		timeout: 5000,
		encoding: 'utf8',
	});
	expect([child.status, child.stdout, child.stderr]).toEqual([0, '', '']);
});
test('unexpected parser faults cannot be reported as ordinary unknown paths or invalid history', () =>
	sandbox((save, _invoke, cwd) => {
		save('scripts/ci/e2e-costs.json', JSON.stringify(costs));
		const modulePath = join(import.meta.dirname, 'e2e-plan.mjs');
		// Inject in a disposable process so a failing assertion cannot affect sibling tests.
		const probe = `
			import assert from 'node:assert/strict';
			import { impact, readCosts } from ${JSON.stringify(modulePath)};
			JSON.parse = () => { throw new RangeError('parser resource failure'); };
			assert.throws(() => impact('["a"]', {event:'pull_request', count:'1'}), RangeError);
			assert.throws(readCosts, RangeError);
		`;
		const child = spawnSync(process.execPath, ['-e', probe], {
			cwd,
			timeout: 5000,
			encoding: 'utf8',
		});
		expect([child.status, child.stderr]).toEqual([0, '']);
	}));
test('CLI enforces regular bounded files and diagnoses bad commands before reading input', () =>
	sandbox((save, invoke, cwd) => {
		const p = invoke(['plan']);
		refuses(p);
		expect(p.stderr).toContain('missing input');
		const bad = invoke(['other', 'data']);
		refuses(bad);
		expect(bad.stderr).toContain('unknown command');
		save('valid', JSON.stringify(listed()));
		symlinkSync('valid', join(cwd, 'link'));
		refuses(invoke(['plan', 'link']));
		for (const [arg, path] of [
			[['plan', 'valid'], 'valid'],
			[['calibrate', 'data'], 'data/runs.json'],
		]) {
			save(path, ' '.repeat(8388609));
			const tooBig = invoke(arg);
			refuses(tooBig);
			expect(tooBig.stderr).toContain('invalid file or size');
		}
	}));
test('impact CLI keeps hostile filenames as single-line data with independent count and broad markers', () =>
	sandbox((save, invoke) => {
		const hostile = spec('$(exit 9)"\nimpact=bad;`false`');
		const E2E_PATHS = JSON.stringify([hostile]);
		const vars = { E2E_PATHS, E2E_CHANGED_COUNT: '1' };
		const out = invoke(['impact'], vars);
		expect(success(out)).toEqual([hostile]);
		expect(out.stdout).toBe(`${E2E_PATHS}\n`);
		save('paths.json', JSON.stringify([wifi]));
		expect(success(invoke(['impact', 'paths.json'], vars))).toEqual([wifi]);
		for (const flag of [
			{ E2E_TRUNCATED: '1' },
			{ E2E_RENAME_AMBIGUOUS: '1' },
			{ GITHUB_EVENT_NAME: 'push' },
			{ E2E_CHANGED_COUNT: '2' },
		]) {
			expect(success(invoke(['impact'], { ...vars, ...flag }))).toBeNull();
		}
		save('paths.json', JSON.stringify(['é'.repeat(16382)]));
		expect(success(invoke(['impact', 'paths.json'], vars))).toEqual(['é'.repeat(16382)]);
		save('paths.json', ' '.repeat(32769));
		expect(success(invoke(['impact', 'paths.json'], vars))).toBeNull();
		expect(success(invoke(['impact', 'missing'], vars))).toBeNull();
	}));
test('plan CLI consumes checked costs only, fails stale census and falls back on missing or unreadable history', () =>
	sandbox((save, invoke) => {
		const args = ['plan', 'census.json'];
		const path = 'scripts/ci/e2e-costs.json';
		const data = listed();
		save('census.json', JSON.stringify(data));
		expect(success(invoke(args)).reason).toBe('missing');
		for (const text of ['{', JSON.stringify(costs).padEnd(1048577)]) {
			save(path, text);
			const invalid = success(invoke(args));
			expect(invalid.reason).toBe('invalid');
			expect(invalid).toEqual(plan(data, null));
		}
		save(path, JSON.stringify(costs).padEnd(1048576));
		const vars = { E2E_IMPACT: JSON.stringify([wifi]) };
		expect(success(invoke(args, vars))).toEqual(plan(data, costs, [wifi]));
		expect(success(invoke(args, { ...vars, GITHUB_EVENT_NAME: 'push' }))).toEqual(
			plan(data, costs),
		);
		save('bun.lock', 'changed');
		refuses(invoke(args));
	}));
test('offline CLI emits only valid models, and returns nonzero on overlap, garbage or failed targets', () =>
	sandbox((save, invoke) => {
		const replayArgs = ['replay', 'data'];
		const path = 'scripts/ci/e2e-costs.json';
		save('data/runs.json', JSON.stringify(history(1, 10)));
		const a = success(invoke(['calibrate', 'data']));
		expect(a).toEqual(calibrate(history(1, 10), fp));
		save(path, JSON.stringify(a));
		refuses(invoke(replayArgs));
		const { runs } = history(11, 5);
		save('data/runs.json', JSON.stringify(seal(runs)));
		expect(success(invoke(replayArgs))).toEqual(replay(seal(runs), a));
		runs[4].lanes[6].tests[0].durations = [1000];
		save('data/runs.json', JSON.stringify(seal(runs)));
		const loss = invoke(replayArgs);
		expect(loss.status).toBe(1);
		expect(JSON.parse(loss.stdout).improved).toBe(false);
		save(path, JSON.stringify({ ...a, version: 9 }));
		const stale = invoke(replayArgs);
		refuses(stale);
		expect(stale.stderr).toContain('invalid replay costs');
		save('data/runs.json', 'not JSON');
		for (const args of [
			['calibrate', 'data'],
			['plan'],
			['impact', 'file', 'extra'],
			['bogus', 'data'],
		])
			refuses(invoke(args));
	}));
