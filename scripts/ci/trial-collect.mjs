import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { YAML } from 'bun';
import { plan, readCosts } from './e2e-plan.mjs';
import { census } from './e2e-receipts.mjs';
import { trials } from './pr-timing.mjs';
import { digest, hash, measureLane, parity, positive } from './trial-receipts.mjs';
import { candidate, generate, images, mixed, workflow } from './trial-workflow.mjs';

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const artifact = (id) => `trial-${id}-1`;

function load(dir) {
	return json(`${dir}/runs.json`).map((run) => {
		assert(positive(run.id));
		const root = `${dir}/${artifact(run.id)}`;
		const verified = `${root}/verified`;
		const lanes = readdirSync(verified, { withFileTypes: true })
			.filter((item) => item.isDirectory())
			.map(({ name }) => [name, json(`${verified}/${name}/lane.json`)]);
		return {
			run,
			meta: json(`${root}/trial.json`),
			expected: json(`${root}/EXPECTED.json`),
			merged: json(`${verified}/merged.json`),
			lanes: Object.fromEntries(lanes),
		};
	});
}

function time(value) {
	assert.match(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u);
	const ms = Date.parse(value);
	assert(positive(ms), 'invalid timestamp');
	return ms;
}

function timeline(job, spec, image) {
	const start = time(job.started_at);
	const end = time(job.completed_at);
	const steps = Object.create(null);
	let previous = start;
	const names = spec.steps.map((s) => s.name);
	for (const step of job.steps) {
		if (step.conclusion === 'skipped') {
			assert.equal(step.name, 'Upload rejected E2E archive diagnostics');
			continue;
		}
		assert.equal(step.conclusion, 'success', step.name);
		const from = time(step.started_at);
		const to = time(step.completed_at);
		assert(previous <= from && from <= to && to <= end, `invalid step ${step.name}`);
		previous = to;
		assert(!Object.hasOwn(steps, step.name));
		steps[step.name] = { from, to };
	}
	assert.deepEqual(
		Object.keys(steps).filter((name) => names.includes(name)),
		names.filter((name) => name !== 'Upload rejected E2E archive diagnostics'),
	);
	const init = steps['Initialize containers'];
	const bootstrap = steps['Trial bootstrap'];
	if (image) {
		assert.equal(job.pull.image, image);
		const from = time(job.pull.started_at);
		const to = time(job.pull.completed_at);
		// Actions rounds step boundaries to seconds, unlike runner log timestamps.
		assert(init.from <= from && from <= to && to < init.to + 1000 && init.to <= bootstrap.from);
	} else assert(!init && !bootstrap && !job.pull);
	return { id: job.id, start, end, init, pull: job.pull, bootstrap, steps };
}

function measure(record, index, source) {
	const { run, meta, expected, lanes, merged } = record;
	const { id, run_attempt, conclusion, jobs, head_sha, head_branch } = run;
	const { arm, native, appTree } = meta;
	assert(positive(id) && positive(run.run_number) && run_attempt === 1 && run.event === 'push');
	assert.equal(run.path, workflow);
	assert.equal(conclusion, 'success', `incomplete or failed attempt ${id}`);
	assert.match(head_sha, /^[a-f0-9]{40}$/u);
	assert.equal(native, index === 0);
	const text = generate(source, { branch: head_branch, arm, native });
	assert.equal(meta.workflow, hash(text), 'wrong workflow');
	const specs = YAML.parse(text).jobs;
	const identity = {
		sha: head_sha,
		runId: String(id),
		attempt: '1',
		lockDigest: hash(readFileSync('bun.lock')),
		configDigest: hash(readFileSync('apps/frontend/playwright.config.ts')),
	};
	assert.deepEqual(merged.run, identity);
	const byName = new Map(jobs.map((job) => [job.name, job]));
	assert(jobs.length === 11 && byName.size === 11);
	assert(
		jobs.every(
			(j) => positive(j.id) && j.run_id === id && j.run_attempt === 1 && j.conclusion === 'success',
		),
	);
	const changes = timeline(byName.get(specs.changes.name), specs.changes);
	const setup = timeline(byName.get(specs['setup-e2e'].name), specs['setup-e2e'], images[arm]);
	const merge = timeline(byName.get(specs['merge-e2e-reports'].name), specs['merge-e2e-reports']);
	assert(time(run.created_at) <= changes.start && changes.end <= setup.start);
	assert(merge.end <= time(run.updated_at));
	const tests = [];
	const clocks = {};
	const receipts = [];
	const diagnostic = ['e2e-html-report', 'e2e-expected-1', artifact(id)];
	const assignments = [];
	const relevant = [];
	const costs = readCosts();
	for (const project of ['desktop', 'mobile']) {
		const listed = expected[project];
		assert.deepEqual(listed.run, identity);
		const target = plan(listed, costs, mixed);
		assert(target.predicted.includes(mixed[1]));
		assert(target.lanes.some((l) => l.priority.length && l.remainder.length));
		const schedule = native ? plan(listed, undefined) : target;
		assert.equal(schedule.mode, native ? 'native' : 'balanced');
		const width = schedule.lanes.length;
		for (const { shard, a11y, priority, remainder } of schedule.lanes) {
			const key = `${project}-${shard}`;
			const job = byName.get(`E2E (${project} shard ${shard}/${width})`);
			const clock = timeline(job, specs['test-e2e'], images[arm]);
			assert(setup.end <= clock.start && clock.end <= merge.start);
			const lane = measureLane(lanes[key], expected, clock);
			assert.equal(lane.key, key);
			assert.equal(lanes[key].planDigest, schedule.planDigest);
			const passes = [];
			if (a11y) passes.push({ name: 'a11y', assigned: expected.a11y.tests.map((t) => t.id) });
			if (native) {
				const pass = expected.plans[key].passes.at(-1);
				passes.push({ name: 'native', assigned: pass.assigned });
			} else {
				if (priority.length) passes.push({ name: 'priority', assigned: priority });
				if (remainder.length) passes.push({ name: 'remainder', assigned: remainder });
			}
			assert(passes.every((p) => p.assigned.length));
			assert.deepEqual(expected.plans[key].passes, passes);
			assignments.push([key, schedule.planDigest, passes]);
			diagnostic.push(`e2e-timing-${key}`, `e2e-lane-${key}-of-${width}`);
			for (const t of lane.tests)
				if (!t.access && target.predicted.includes(t.row.file))
					for (const a of t.attempts) if (a.status !== 'skipped') relevant.push(a.start);
			tests.push(...lane.tests);
			receipts.push(...lane.blobs);
			clocks[key] = { ...clock, first: lane.first, preparation: lane.first - clock.start };
		}
		const rows = tests.filter((t) => !t.access && t.row.project === project).map((t) => t.row);
		assert.deepEqual(census(identity, project, rows), listed);
	}
	assert.deepEqual(
		census(
			identity,
			'desktop',
			tests.filter((t) => t.access).map((t) => t.row),
		),
		expected.a11y,
	);
	assert.equal(Object.keys(lanes).length, 8);
	assert.equal(Object.keys(expected.plans).length, 8);
	assert.equal(new Set(receipts).size, receipts.length);
	assert(relevant.length, 'no affected case ran');
	const artifacts = run.artifacts
		.filter((a) => positive(a.size_in_bytes) && !a.expired)
		.map((a) => a.name);
	const diagnostics = diagnostic.every((name) => artifacts.includes(name));
	const { digests, ...events } = parity(tests, merged);
	const slowestMs = Math.max(...Object.values(clocks).map((c) => c.preparation));
	const totalMs = merge.steps['Upload merged E2E report'].to - setup.start;
	return {
		base: {
			id: String(id),
			run_attempt,
			conclusion,
			appTree,
			lock: identity.lockDigest,
			...digests,
			diagnostics,
		},
		timing: { arm, slowestMs, worstMs: slowestMs, totalMs },
		audit: {
			index,
			id,
			run_attempt,
			head_sha,
			meta,
			setup,
			clocks,
			merge,
			events,
			receipts,
			plan: digest(assignments),
			firstRelevantMs: Math.min(...relevant) - setup.start,
		},
	};
}

export function collect(records) {
	assert(Array.isArray(records) && records.length === 10, 'need ten runs');
	const source = readFileSync(candidate, 'utf8');
	const seen = new Set();
	const rows = records.map((record, i) => {
		const { run } = record;
		assert.equal(run.head_branch, records[0].run.head_branch);
		assert.equal(run.run_number, records[0].run.run_number + i);
		for (const key of [run.head_sha, ...run.jobs.map((job) => job.id)]) {
			assert(!seen.has(key), 'duplicate attempt evidence');
			seen.add(key);
		}
		const row = measure(record, i, source);
		if (i) assert(time(records[i - 1].run.updated_at) <= time(run.created_at));
		return row;
	});
	const [control, ...rotation] = rows;
	const result = {
		mode: 'trials',
		native: control.base,
		rotation: rotation.map(({ base, timing, audit }) => {
			assert.equal(audit.plan, rotation[0].audit.plan, 'changed assignments');
			const added = (key) =>
				audit.events[key].filter((x) => !control.audit.events[key].includes(x)).length;
			return {
				...base,
				...timing,
				addedRetries: added('retries'),
				addedFailures: added('failures'),
				addedFlakes: added('flakes'),
			};
		}),
	};
	trials(result);
	return { result, audit: rows.map((r) => r.audit) };
}

if (import.meta.main) {
	assert.equal(process.argv.length, 4, 'usage: trial-collect.mjs DIR AUDIT.json');
	const { result, audit } = collect(load(process.argv[2]));
	writeFileSync(process.argv[3], JSON.stringify(audit), { flag: 'wx' });
	process.stdout.write(`${JSON.stringify(result)}\n`);
}
