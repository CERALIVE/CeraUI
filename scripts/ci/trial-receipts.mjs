import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const positive = (n) => Number.isSafeInteger(n) && n > 0;

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const digest = (rows) => hash(JSON.stringify(rows.map((row) => JSON.stringify(row)).sort()));

export function measureLane(lane, reference, clock) {
	const { project, shard, planDigest, passes, a11y, ...header } = lane;
	const key = `${project}-${shard}`;
	assert.deepEqual({ project, ...header }, reference[project]);
	assert.deepEqual(a11y, key === 'desktop-1' ? reference.a11y : undefined);
	assert.deepEqual(
		{ planDigest, passes: passes.map(({ name, assigned }) => ({ name, assigned })) },
		reference.plans[key],
	);
	const step = clock.steps['Run accessibility then planned functional passes'];
	let previous = step.from;
	const tests = [];
	const blobs = [];
	for (const pass of passes) {
		assert.equal(pass.exit, 0);
		assert.equal(pass.status, 'passed');
		assert.match(pass.blobDigest, /^[a-f0-9]{64}$/u);
		blobs.push(pass.blobDigest);
		assert(positive(pass.started) && positive(pass.finished) && previous <= pass.started);
		assert(pass.started <= pass.finished && pass.finished < step.to + 1000);
		previous = pass.finished;
		const times = new Map(pass.timings.map((t) => [JSON.stringify([t.id, t.retry]), t]));
		assert.equal(times.size, pass.timings.length);
		assert.deepEqual(pass.results.map((row) => row.id).sort(), pass.assigned.toSorted());
		for (const row of pass.results) {
			assert.equal(row.project, project);
			assert(['expected', 'skipped', 'flaky'].includes(row.outcome));
			assert(Array.isArray(row.attempts) && row.attempts.length);
			const attempts = row.attempts.map((a, retry) => {
				assert(a.retry === retry && a.started === true && a.ended === true);
				assert(['passed', 'failed', 'skipped', 'timedOut'].includes(a.status));
				assert(a.reason === null || (a.status === 'skipped' && typeof a.reason === 'string'));
				const id = JSON.stringify([row.id, retry]);
				const t = times.get(id);
				assert(times.delete(id) && t.project === project);
				assert(['passed', 'failed', 'skipped'].includes(t.expectedStatus));
				assert(positive(t.start) && positive(t.end) && t.start >= pass.started);
				assert(t.start <= t.end && t.end <= pass.finished);
				return { ...a, start: t.start, expectedStatus: t.expectedStatus };
			});
			tests.push({ row, attempts, access: pass.name === 'a11y' });
		}
		assert.equal(times.size, 0);
	}
	const first = Math.min(
		...tests.flatMap(({ attempts }) =>
			attempts.filter((a) => a.status !== 'skipped').map((a) => a.start),
		),
	);
	assert(positive(first), 'no browser test');
	return { key, tests, blobs, first };
}

export function parity(tests, merged) {
	const rows = tests.map(({ row }) => row);
	assert.equal(merged.status, 'passed');
	assert.equal(merged.version, 1);
	assert.equal(digest(rows), digest(merged.results), 'merged receipt mismatch');
	const membership = [];
	const skips = [];
	const eligibility = [];
	const retries = [];
	const failures = [];
	const flakes = [];
	for (const { row, attempts, access } of tests) {
		const key = [row.project, row.id];
		membership.push([key, access, row.file, row.titles, row.repeatEachIndex]);
		// measureLane verifies contiguous retry indices. Preserve their order and
		// count inside each identity; only the outer set is sorted by digest().
		const history = attempts.map((a) => [a.expectedStatus, a.status, a.reason]);
		eligibility.push([key, row.expectedStatus, row.outcome, history]);
		if (row.outcome === 'flaky') flakes.push(JSON.stringify(key));
		for (const a of attempts) {
			const attempt = JSON.stringify([...key, a.retry]);
			if (a.retry) retries.push(attempt);
			if (a.status === 'skipped') skips.push([attempt, a.reason]);
			else if (a.status !== a.expectedStatus) failures.push(attempt);
		}
	}
	return {
		digests: {
			membership: digest(membership),
			skips: digest(skips),
			eligibility: digest(eligibility),
		},
		retries,
		failures,
		flakes,
	};
}
