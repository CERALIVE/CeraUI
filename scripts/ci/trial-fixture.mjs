import { readFileSync } from 'node:fs';
import { YAML } from 'bun';
import { plan, readCosts } from './e2e-plan.mjs';
import { census } from './e2e-receipts.mjs';
import { hash } from './trial-receipts.mjs';
import { candidate, generate, images, mixed, workflow } from './trial-workflow.mjs';

const source = readFileSync(candidate, 'utf8');
const costs = readCosts();
const branch = 'ci/ceraui-pr-critical-path';
export const arms =
	'ubuntu ubuntu microsoft chialab microsoft chialab ubuntu chialab ubuntu microsoft'.split(' ');
// Container boundaries from Build Check job 152070410977, shifted by run.
export const origin = Date.parse('2026-12-14T22:16:15Z');
export const stamp = (ms) => new Date(ms).toISOString();

export function fixture(arm, index) {
	const native = index === 0;
	const text = generate(source, { branch, arm, native });
	const specs = YAML.parse(text).jobs;
	const id = index + 101;
	const base = origin + index * 600000;
	const identity = {
		sha: String(id).padStart(40, '0'),
		runId: String(id),
		attempt: '1',
		lockDigest: costs.lockDigest,
		configDigest: costs.configDigest,
	};
	const jobs = [];
	const artifacts = [];
	const add = (name) => artifacts.push({ name, size_in_bytes: 42 });
	function job(key, start, name = specs[key].name) {
		const steps = [];
		const spec = specs[key];
		let cursor = start;
		function step(name, ms) {
			steps.push({
				name,
				started_at: stamp(cursor),
				completed_at: stamp(cursor + ms),
				conclusion: 'success',
			});
			cursor += ms;
		}
		step('Set up job', 2000);
		let pull;
		if (spec.container) {
			step('Initialize containers', 27000);
			pull = {
				image: images[arm],
				started_at: stamp(start + 3000),
				completed_at: stamp(start + 28000),
			};
		}
		for (const s of spec.steps) {
			if (s.name === 'Upload rejected E2E archive diagnostics') continue;
			step(
				s.name,
				s.name === 'Trial bootstrap'
					? 5000
					: s.name.startsWith('Run accessibility')
						? 100000
						: 1000,
			);
		}
		jobs.push({
			id: id * 100 + jobs.length,
			run_id: id,
			run_attempt: 1,
			name,
			steps,
			pull,
			started_at: stamp(start),
			completed_at: stamp(cursor),
			conclusion: 'success',
		});
	}
	job('changes', base);
	job('setup-e2e', base + 10000);
	add(`trial-${id}-1`);
	add('e2e-expected-1');
	add('e2e-html-report');
	const run = {
		id,
		head_sha: identity.sha,
		head_branch: branch,
		run_number: index + 1,
		path: workflow,
		run_attempt: 1,
		event: 'push',
		conclusion: 'success',
		jobs,
		artifacts,
		created_at: stamp(base),
		updated_at: stamp(base + 500000),
	};
	const meta = { native, arm, appTree: 'a'.repeat(40), workflow: hash(text) };
	const merged = { version: 1, status: 'passed', run: identity, results: [] };
	const lanes = {};
	const expected = { plans: {} };
	for (const project of ['desktop', 'mobile']) {
		const tests = Array.from({ length: 17 }, (_, i) => ({
			project,
			id: `${project}-${i}`,
			file:
				i === 1 ? mixed[1] : `apps/frontend/tests/e2e/${i === 2 ? 'a-wifi-' : 'case'}${i}.spec.ts`,
			titles: [`case${i}`],
			repeatEachIndex: 0,
			expectedStatus: 'passed',
		}));
		const listed = census(identity, project, tests.slice(1));
		expected[project] = listed;
		if (project === 'desktop') expected.a11y = census(identity, project, [tests[0]]);
		const schedule = native ? plan(listed, undefined) : plan(listed, costs, mixed);
		const width = schedule.lanes.length;
		for (const { shard, a11y, priority, remainder } of schedule.lanes) {
			const key = `${project}-${shard}`;
			const start = base + 100000;
			job('test-e2e', start, `E2E (${project} shard ${shard}/${width})`);
			add(`e2e-timing-${key}`);
			add(`e2e-lane-${key}-of-${width}`);
			const passes = [];
			const planDigest = schedule.planDigest;
			const definitions = [];
			function pass(name, assigned) {
				if (!assigned.length) return;
				definitions.push({ name, assigned });
				const started = start + 60000 + shard * 100 + passes.length * 3000;
				const timings = [];
				const results = assigned.map((testId) => {
					const test = tests.find((t) => t.id === testId);
					const attempt = { started: true, ended: true, retry: 0, status: 'passed', reason: null };
					timings.push({
						project,
						id: testId,
						retry: 0,
						start: started + 11,
						end: started + 55,
						expectedStatus: 'passed',
					});
					return { ...test, outcome: 'expected', attempts: [attempt] };
				});
				merged.results.push(...results);
				passes.push({
					name,
					assigned,
					started,
					finished: started + 2000,
					results,
					timings,
					status: 'passed',
					exit: 0,
					blobDigest: hash(`${id}/${key}/${name}`),
				});
			}
			if (a11y) pass('a11y', [tests[0].id]);
			if (native)
				pass(
					'native',
					tests
						.slice(1)
						.filter((_, i) => i % width === shard - 1)
						.map((t) => t.id),
				);
			else {
				pass('priority', priority);
				pass('remainder', remainder);
			}
			expected.plans[key] = { planDigest, passes: definitions };
			lanes[key] = { ...listed, shard, planDigest, passes, a11y: a11y ? expected.a11y : undefined };
		}
	}
	job('merge-e2e-reports', base + 350000);
	return { run, meta, merged, expected, lanes };
}
