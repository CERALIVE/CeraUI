import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'bun';
import { collect, collectCandidate, listingPages } from './collect-pr-timing.mjs';
import * as timing from './pr-timing.mjs';
import { report as replay, summarizeAttempts as report } from './pr-timing.mjs';
import { inventories, inventoryDigest, matchesRollout, versions } from './pr-timing-inventory.mjs';
import { digest } from './pr-timing-snapshot.mjs';
import workflow from './pr-timing-workflow.json' with { type: 'json' };

const at = (s) => new Date(Date.UTC(2026, 11, 14, 0, 0, s)).toISOString();

const proof = 'd'.repeat(64);
const delivery = 49603487855;
const epoch = Date.parse('2026-12-15T17:31:48Z');

function sample(
	index,
	n,
	{
		gap = 3,
		one = false,
		delay = 0,
		cost = 0,
		outcome = 'success',
		older = false,
		created = index * 2000,
	},
) {
	const arm = index < 0 || older ? 'control' : 'candidate';
	const id = index < 0 ? 49316071440 + index : delivery + index;
	const time = (s) => new Date(epoch + (created + s) * 1000).toISOString().replace('.000Z', 'Z');
	const jobs = [];
	const lanes = [];
	const offset = (n - 1) * 1000;
	for (const [name, steps] of inventories[arm]) {
		const lane = name.startsWith('E2E (');
		const first = name === 'E2E (desktop shard 1/5)';
		const timing = new Map([
			['Change detection', [1, 5]],
			['E2E setup (package deps, browser cache, frontend build)', [6, 50]],
			['Merge FE unit blob reports', [120, 130]],
			['Merge E2E blob reports', [650 + delay, 690 + delay]],
			['Test (unit + E2E guardrails)', [700 + delay, 720 + delay]],
			['Build amd64', [6, 100 + cost]],
			['Visual subset (pinned container)', [60, 100]],
		]);
		const [start, end] = lane
			? [50 + (first || !one ? gap : 3), 640 + (first ? delay : 0)]
			: (timing.get(name) ?? [6, 100]);
		const conclusion = name === 'Test (unit + E2E guardrails)' ? outcome : 'success';
		const job = {
			id: (index + 32) * 1000 + n * 100 + jobs.length,
			name,
			conclusion,
			started_at: time(start + offset),
			completed_at: time(end + offset),
		};
		jobs.push({
			...job,
			steps: steps.map((label, i) => ({
				number: i + 1,
				name: label,
				conclusion,
				started_at: job.started_at,
				completed_at: job.completed_at,
			})),
		});
		if (lane)
			lanes.push({
				jobId: job.id,
				planDigest: proof,
				assigned: digest(job.id),
				observed: digest(job.id),
				a11y: Number(first),
				reason: null,
				predicted: ['example.spec.ts'],
				firstRelevant: first ? time(80 + offset) : null,
				firstFailure: null,
				hits: 0,
				misses: 0,
				failures: 0,
				recovered: false,
			});
	}
	const identity = { id, run_attempt: n, tested_sha: 'b'.repeat(40) };
	return {
		...identity,
		...versions[arm],
		jobs,
		event: 'pull_request',
		head_sha: index === 0 ? '0b802cc651fbf8ba9bfe405fc0fb4bef177f6e8b' : 'a'.repeat(40),
		created_at: time(0),
		run_started_at: time(offset),
		conclusion: outcome,
		environment: proof,
		code: true,
		visual: true,
		evidence: {
			...identity,
			logs: proof,
			json: proof,
			retryOnly: false,
			infrastructure: false,
			lanes: older ? null : lanes,
		},
	};
}

function fixture(count = 31, options = () => ({}), controlOptions = () => ({})) {
	const listing = [];
	const runs = [];
	const allEvents = [];
	for (let i = -31; i < count; i++) {
		const config = i < 0 ? controlOptions(i) : options(i);
		const group = [sample(i, 1, config)];
		if (config.rescue) group.push(sample(i, 2, { older: config.older }));
		if (config.third) group.push(sample(i, 3, { outcome: config.third }));
		const { id, head_sha, created_at, run_started_at, event, run_attempt, conclusion } =
			group.at(-1);
		const updated_at = group.at(-1).jobs.find((j) => j.name === summary).completed_at;
		listing.push({
			id,
			head_sha,
			created_at,
			run_started_at,
			updated_at,
			event,
			run_attempt,
			conclusion,
			status: 'completed',
			path: '.github/workflows/build-check.yml',
		});
		for (const run of group) runs.push({ ...run, latest: { run_attempt, conclusion } });
		if (i === 0) {
			for (let p = 0; p < 29; p++) allEvents.push({ id: p + 1, event: 'push' });
		}
		allEvents.push({ id, event });
	}
	const ledger = runs.map(({ id, run_attempt, conclusion, jobs }) => ({
		id,
		run_attempt,
		conclusion,
		jobsSha256: digest(jobs),
	}));
	return {
		origin: 'fixture',
		query: {
			repo: 'CERALIVE/CeraUI',
			workflow: 'build-check.yml',
			event: 'pull_request',
			created: '>=2026-12-14',
		},
		listing,
		total_count: listing.length,
		truncated: false,
		confirmation: structuredClone(listing),
		allEvents: allEvents.map((row, i) => ({ ...row, number: 2323 + i })),
		coverage: { complete: true, through: '2026-12-17T00:00:00Z' },
		runs: runs.reverse(),
		ledger,
		review: { newFlake: false, lostSignal: false, investigated: false, sha256: proof },
		mixed: {
			native: {
				appTree: 'a'.repeat(40),
				membership: proof,
				affected: proof,
				firstRelevantMs: 101,
				sha256: proof,
			},
			ordered: {
				appTree: 'a'.repeat(40),
				membership: proof,
				affected: proof,
				firstRelevantMs: 100,
				sha256: digest(1),
			},
		},
	};
}

function invokeCandidate(source, exit, sealed = null) {
	const snapshot = sealed ?? {
		mode: 'candidate',
		manifest: { version: 1, inventoryDigest, sha256: digest(source) },
		source,
	};
	const child = spawnSync(
		[process.execPath, join(import.meta.dir, 'pr-timing.mjs'), '/dev/stdin'],
		{
			env: process.env,
			stdin: Buffer.from(JSON.stringify(snapshot)),
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	expect(child.exitCode, child.stderr.toString()).toBe(exit);
	if (exit === 1) {
		expect(child.stdout.toString()).toBe('');
		return child.stderr.toString();
	}
	const result = JSON.parse(child.stdout.toString());
	expect(result.qualified).toBe(false);
	return result;
}

test('candidate CLI selects the first 31 by creation, not input order, head or later performance', () => {
	const source = fixture(32, (i) => (i === 31 ? { delay: 300 } : { gap: 13 }));
	const snapshot = collectCandidate(source);
	const result = invokeCandidate(source, 0, snapshot);
	expect(result.decision).toBe('fixture-pass');
	expect(result.candidate).toMatchObject({
		count: 31,
		heads: 2,
		seconds: { median: 720, p90: 720 },
		maxGap: { count: 31, p90: 13 },
		pooledGap: { count: 248, p90: 13 },
		firstRelevant: { median: 80 },
	});
	expect(result.candidate.attempts.at(-1).id).toBe(delivery + 30);
	expect(result.gaps).toEqual({ perRun: true, pooled: true });
	source.runs[0].head_sha = 'f'.repeat(40);
	expect(invokeCandidate(source, 1, snapshot)).toContain('seal');
});

test('candidate CLI detects a delayed shard at rank 28 and distinct queue and cost misses', () => {
	const delayed = invokeCandidate(
		fixture(31, (i) => ({ delay: i < 4 ? 121 : 0 })),
		3,
	);
	expect(delayed.misses).toContain('p90 > 840s');
	expect(delayed.candidate.seconds.p90).toBe(841);
	const queue = invokeCandidate(
		fixture(31, () => ({ gap: 14 })),
		3,
	);
	expect(queue.gaps).toEqual({ perRun: false, pooled: false });
	const sensitivity = invokeCandidate(
		fixture(31, (i) => ({ gap: i < 4 ? 14 : 3, one: true })),
		2,
	);
	expect(sensitivity.gaps).toEqual({ perRun: false, pooled: true });
	expect(
		invokeCandidate(
			fixture(31, () => ({ cost: 590 })),
			3,
		).misses,
	).toContain('runner cost > 110%');
});

test('candidate CLI keeps a rescued first, cancellation and short cohort outside latency', () => {
	const source = fixture(32, (i) => {
		if (i === 2) return { outcome: 'failure', rescue: true };
		return i === 3 ? { outcome: 'cancelled' } : {};
	});
	const { candidate, decision, pending } = invokeCandidate(source, 3);
	expect(decision).toBe('missed-target');
	expect(pending).toContain('Need 31 green firsts per arm');
	expect(candidate.count).toBe(30);
	expect(candidate.first.failure).toMatchObject({ affected: 1, known: 32 });
	expect(candidate.first.cancelled.affected).toBe(1);
	expect(candidate.reruns.total).toBe(1);
	const first = source.runs.find((r) => r.id === delivery + 2 && r.run_attempt === 1);
	first.conclusion = 'success';
	expect(invokeCandidate(source, 1)).toContain('ledger');
});

for (const count of [31, 32]) {
	test(`failed first rescued by workflow rerun misses with ${count - 1} other greens`, () => {
		const source = fixture(count, (i) => (i === 10 ? { outcome: 'failure', rescue: true } : {}));
		const result = invokeCandidate(source, 3);
		expect(result.decision).toBe('missed-target');
		expect(result.misses).toEqual(['Workflow rescue 49603487865/1 -> 49603487865/2']);
		expect(result.candidate.count).toBe(count - 1);
		expect(result.candidate.firstOutcomes).toEqual({ success: count - 1, failure: 1 });
		expect(result.candidate.latest).toEqual({ success: count });
		expect(result.candidate.attempts.filter((r) => r.id === delivery + 10)).toMatchObject([
			{ run_attempt: 1, conclusion: 'failure', green: false, seconds: null },
			{ run_attempt: 2, conclusion: 'success', green: false, seconds: null },
		]);
	});
}

test('rescue survives a later cancellation but does not leak from controls or overlap context', () => {
	const source = fixture(32, (i) =>
		i === 10 ? { outcome: 'failure', rescue: true, third: 'cancelled' } : {},
	);
	expect(invokeCandidate(source, 3).misses).toContain(
		'Workflow rescue 49603487865/1 -> 49603487865/2',
	);
	const clean = fixture(
		33,
		(i) => {
			if (i === 1) return { outcome: 'cancelled', rescue: true };
			return i === 32 ? { outcome: 'failure', rescue: true } : {};
		},
		(i) => (i === -1 ? { outcome: 'failure', rescue: true } : {}),
	);
	const result = invokeCandidate(clean, 2);
	expect(result.misses).toEqual([]);
	expect(result.control.firstOutcomes.failure).toBe(1);
	expect(result.candidate.reruns.total).toBe(1);
	expect(result.candidate.firstOutcomes.cancelled).toBe(1);
});

function refreshJobs(source, run) {
	const row = source.ledger.find((r) => r.id === run.id && r.run_attempt === run.run_attempt);
	row.jobsSha256 = digest(run.jobs);
}

function mixedWindow() {
	// Same PR ordering, scopes and outcomes as Build Check 2383 through 2399.
	const source = fixture(13, (i) => {
		if (i === 0 || i === 8) return {};
		const outcome = [1, 4, 5, 6].includes(i) ? 'cancelled' : i === 3 ? 'failure' : 'success';
		const created = i === 9 ? 16100 : i === 10 ? 16600 : i * 2000;
		return { older: true, outcome, created };
	});
	for (const row of source.runs.filter((r) => r.id > delivery && r.id !== delivery + 8)) {
		row.environment = null;
		if (row.conclusion !== 'success') {
			for (const name of [visual, summary]) {
				const job = row.jobs.find((j) => j.name === name);
				job.conclusion = 'failure';
				job.steps.at(-1).conclusion = 'failure';
			}
			if (row.conclusion === 'cancelled') {
				const merger = row.jobs.find((j) => j.name === merge);
				merger.conclusion = 'cancelled';
				merger.steps = [];
			}
		}
		if (row.id === delivery + 9) {
			row.code = row.visual = false;
			const names = hostedDocs()
				.jobs.slice(1, -1)
				.map((j) => j.name);
			const skips = names.map((name, i) => ({
				...row.jobs[i + 1],
				name,
				steps: [],
				conclusion: 'skipped',
			}));
			row.jobs = [row.jobs[0], ...skips, row.jobs.find((j) => j.name === summary)];
			row.jobs.at(-1).id += 500000;
		}
		refreshJobs(source, row);
	}
	return source;
}

test('rollout requires the exact eleven preserved fingerprints and squash push', () => {
	// Independently computed from the two listings, event, complete sanitized
	// attempt and job ledger for each PR. No hosted payloads in the repository.
	const fingerprints = [
		'18d48b6a40c37590a7d5e65f47637e70b7005dfc74d2188f3a07824e182bcec5',
		'1e9b23a66cbf90c79f1982d08332093c3f3776b2d305c1229bdadbd9ff759edc',
		'87fa0dd96a955d98a236806c0b8d6e024ba1988cd76e06c8011776ae77b89973',
		'0c2499a91f767778e9673ae0f6fb7a1c7b217a8ca9a035cafabd1811fc9850a0',
		'0df882c7c08ffeab7e2d3ace56efcf7ced6335c9cdb2a64d538ec086d0209d05',
		'193c1662ce5221747385a6efd3f708775f238e21f322df7c2d328333ddf0acb3',
		'e25daac45f963515748e29ce619c5c39b8e6199e6e5f661b47cf75d40a8800b0',
		'88b20814f214eba0ed710b876848a91b9737047a5d4f71a936a11bb64fafcadd',
		'1d18c8576729dfaa84e36cc180ad167efb846224412240d18d87d8d92f4852b3',
		'76da6366b660025d995c8478197b8aa5e353822b67b9ee8ec54583e49f27405a',
		'c2791451a4cd257379becccb90acbe9c19fd3923574f1f1db79906e7b313f6a4',
	];
	const push = { id: 49652924054, number: 2398, event: 'push', created: '2026-12-15T21:34:03Z' };
	expect(matchesRollout(fingerprints, push)).toBe(true);
	for (const patch of [
		{ id: 49652993648 },
		{ number: 2399 },
		{ event: 'pull_request' },
		{ created: '2026-12-15T21:34:04Z' },
		{ head_sha: 'a'.repeat(40) },
	])
		expect(matchesRollout(fingerprints, { ...push, ...patch })).toBe(false);
	expect(matchesRollout(fingerprints, undefined)).toBe(false);
	for (const i of fingerprints.keys())
		expect(matchesRollout(fingerprints.with(i, proof), push)).toBe(false);
	expect(matchesRollout(fingerprints.slice(1), push)).toBe(false);
	expect(matchesRollout([...fingerprints, proof], push)).toBe(false);
});

test('rollout identity alone does not excuse generic old work or a later rerun', () => {
	const source = fixture(15, (i) =>
		i === 1 ? { older: true, rescue: true } : { created: i * 800 },
	);
	source.allEvents.push({
		id: 49652924054,
		number: 2398,
		event: 'push',
		created: '2026-12-15T21:34:03Z',
	});
	const result = invokeCandidate(source, 2);
	expect(result.pending).toContain('Intervening older workflow');
	expect(result.intervening.attempts).toHaveLength(2);
});

test('rollout push cannot stand in for an entirely absent historical roster', () => {
	const source = fixture(31, (i) => ({ created: i * 1000 }));
	for (const row of source.allEvents) if (row.number >= 2398) row.number++;
	source.allEvents.push({
		id: 49652924054,
		number: 2398,
		event: 'push',
		created: '2026-12-15T21:34:03Z',
	});
	source.auditOnly = true;
	expect(invokeCandidate(source, 2).pending).toContain('Unverified workflow transition');
});

for (const outcome of ['cancelled', 'failure']) {
	test(`partial candidate rejects legacy backend and lane steps on ${outcome}`, () => {
		const source = fixture(2, (i) => (i === 1 ? { outcome } : {}));
		const run = source.runs[0];
		for (const [jobName, label] of [
			[backend, 'Release/package contract gate'],
			[
				'E2E (desktop shard 1/5)',
				'Accessibility gate (axe-core \u2014 critical/serious, baselined)',
			],
			[
				'E2E (mobile shard 1/3)',
				'Functional E2E (screenshot-free, no @visual, a11y gated separately)',
			],
		]) {
			const job = run.jobs.find((j) => j.name === jobName);
			const original = structuredClone(job);
			job.conclusion = outcome;
			job.steps = [{ ...job.steps[0], name: label, conclusion: outcome }];
			run.evidence.lanes = null;
			refreshJobs(source, run);
			expect(invokeCandidate(source, 1)).toContain('unexpected step');
			expect(() => collectCandidate(source)).toThrow('unexpected step');
			Object.assign(job, original);
		}
	});
}

test('partial candidate checks completed setup while allowing genuinely cancelled lanes', () => {
	const source = fixture(2, (i) => (i === 1 ? { outcome: 'cancelled' } : {}));
	const run = source.runs[0];
	const lane = run.jobs.find((j) => j.name === 'E2E (mobile shard 2/3)');
	lane.conclusion = 'cancelled';
	lane.steps = [];
	run.evidence.lanes = run.evidence.lanes.filter((l) => l.jobId !== lane.id);
	refreshJobs(source, run);
	expect(invokeCandidate(source, 2).candidate.first.cancelled.affected).toBe(1);
	const setup = run.jobs.find((j) => j.name.startsWith('E2E setup'));
	setup.steps = setup.steps.filter((s) => s.name !== 'Upload independent E2E census');
	refreshJobs(source, run);
	expect(invokeCandidate(source, 1)).toContain('missing step Upload independent E2E census');
});

test('partial candidate permits conditional impact skips only without confirmed code scope', () => {
	const source = fixture(2, (i) => (i === 1 ? { outcome: 'cancelled' } : {}));
	const run = source.runs[0];
	run.code = run.visual = false;
	run.jobs = run.jobs.filter((j) => j.name === 'Change detection' || j.name === summary);
	run.jobs[0].steps = run.jobs[0].steps.slice(0, 3);
	run.evidence.lanes = null;
	refreshJobs(source, run);
	expect(invokeCandidate(source, 2).candidate.first.eligible).toBe(1);
	run.code = null;
	expect(invokeCandidate(source, 2).candidate.first.unknownScope).toBe(1);
	run.code = true;
	expect(invokeCandidate(source, 1)).toContain('missing step Setup Bun for impact data');
});

test('partial candidate permits rejection diagnostics only on the failed report merge', () => {
	const source = fixture(2, (i) => (i === 1 ? { outcome: 'failure' } : {}));
	const run = source.runs[0];
	const job = run.jobs.find((j) => j.name === merge);
	job.conclusion = 'failure';
	job.steps.at(-2).conclusion = 'failure';
	const diagnostic = {
		...job.steps.at(-1),
		number: 90,
		name: 'Upload rejected E2E archive diagnostics',
	};
	job.steps.push(diagnostic);
	refreshJobs(source, run);
	expect(invokeCandidate(source, 2).candidate.first.failure.affected).toBe(1);
	run.jobs.find((j) => j.name === summary).steps.push(diagnostic);
	refreshJobs(source, run);
	expect(invokeCandidate(source, 1)).toContain('unexpected step');
});

test('mixed workflow audit separates all eleven intervening PRs but retains their overlaps', () => {
	const source = mixedWindow();
	const result = invokeCandidate(source, 2, collectCandidate(source));
	expect(result.control).toEqual(replay(collectCandidate(fixture(2))).control);
	expect(result.candidate.firstOutcomes).toEqual({ success: 2 });
	expect(result.candidate.attempts.map((r) => r.id)).toEqual([delivery, delivery + 8]);
	expect(result.candidate.attempts[1].overlap).toEqual([`${delivery + 9}/1`, `${delivery + 10}/1`]);
	expect(result.candidate.strata.overlap.seconds.count).toBe(1);
	expect(result.candidate.pooledGap.count).toBe(16);
	const audit = result.intervening;
	expect(audit.firstOutcomes).toEqual({ success: 6, failure: 1, cancelled: 4 });
	expect(audit.attempts.map((r) => r.id - delivery)).toEqual([1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12]);
	expect(audit.attempts.filter((r) => r.code)).toHaveLength(10);
	expect(audit.attempts[0]).toMatchObject({
		conclusion: 'cancelled',
		summary: 'failure',
		workflowSha256: workflow.workflowSha256,
		reason: 'older-workflow',
	});
	expect(audit.attempts[7]).toMatchObject({
		docs: true,
		code: false,
		visual: false,
		summary: 'success',
		overlap: [`${delivery + 8}/1`, `${delivery + 10}/1`],
	});
	expect(result.misses).toEqual([]);
});

test('mixed workflow audit cannot fill a candidate slot or rescue a failed candidate', () => {
	const source = fixture(35, (i) => {
		if (i === 1) return { older: true, delay: 500, gap: 80 };
		if (i === 2) return { older: true, outcome: 'failure', rescue: true };
		if (i === 3) return { outcome: 'failure', rescue: true };
		return {};
	});
	const result = invokeCandidate(source, 3);
	expect(result.candidate.count).toBe(31);
	expect(result.candidate.attempts.at(-1).id).toBe(delivery + 33);
	expect(result.candidate.first.failure).toMatchObject({ affected: 1, known: 32 });
	expect(result.candidate.reruns.total).toBe(1);
	expect(result.intervening.attempts.map((r) => r.run_attempt)).toEqual([1, 1, 2]);
	expect(result.intervening.latest).toEqual({ success: 2 });
	expect(result.misses).toEqual([`Workflow rescue ${delivery + 3}/1 -> ${delivery + 3}/2`]);
	expect(result.pending).toContain('Intervening older workflow');
});

test('mixed workflow hold preserves complete compatible measurements and unchanged controls', () => {
	const baseline = replay(collectCandidate(fixture()));
	const result = invokeCandidate(
		fixture(32, (i) => (i === 5 ? { older: true, gap: 100, delay: 300 } : {})),
		2,
	);
	expect(result.pending).toEqual(['Intervening older workflow']);
	expect(result.control).toEqual(baseline.control);
	for (const metric of ['count', 'seconds', 'maxGap', 'pooledGap', 'runnerMinutes', 'first', 'all'])
		expect(result.candidate[metric]).toEqual(baseline.candidate[metric]);
	expect(result.gaps).toEqual(baseline.gaps);
});

test('mixed workflow keeps a jobless cancellation and missing summary in the audit', () => {
	const source = fixture(2, (i) => (i === 1 ? { older: true, outcome: 'cancelled' } : {}));
	const run = source.runs[0];
	Object.assign(run, { jobs: [], code: null, visual: null, evidence: null });
	refreshJobs(source, run);
	const result = invokeCandidate(source, 2);
	expect(result.intervening.missingSummary).toEqual([`${run.id}/1`]);
	expect(result.intervening.attempts[0]).toMatchObject({
		runnerSeconds: null,
		overlap: null,
		summary: 'missing',
	});
	expect(result.candidate.missingSummary).toEqual([]);
});

test('mixed workflow requires compatible provenance before consuming the 31st slot', () => {
	for (const field of [
		'workflowSha256',
		'runnerSha256',
		'plannerSha256',
		'tested_sha',
		'environment',
	]) {
		const source = fixture(32);
		const run = source.runs[1];
		run[field] = null;
		if (field === 'tested_sha') run.evidence.tested_sha = null;
		const result = replay(collectCandidate(source));
		expect(result.decision).toBe('pending');
		expect(result.candidate.count).toBe(31);
		expect(result.candidate.attempts.at(-1).id).toBe(delivery + 31);
		expect(result.intervening.attempts[0]).toMatchObject({
			id: run.id,
			reason: 'unverified-version',
		});
	}
});

test('mixed workflow rejects roster, version and checked-out graph contradictions even with fresh seals', () => {
	for (const [reason, edit] of [
		[
			'workflowSha256',
			(r) => {
				r.workflowSha256 = 'e'.repeat(64);
			},
		],
		[
			'runnerSha256',
			(r) => {
				r.runnerSha256 = versions.candidate.runnerSha256;
			},
		],
		[
			'plannerSha256',
			(r) => {
				r.plannerSha256 = '';
			},
		],
		[
			'lane',
			(r) => {
				r.evidence.lanes = [{ jobId: r.jobs[0].id }];
			},
		],
		[
			'checkout',
			(r) => {
				r.jobs[0].checkoutSha = r.head_sha;
			},
		],
		[
			'scope',
			(r) => {
				r.visual = false;
			},
		],
		[
			'missing step',
			(r) => {
				r.jobs.find((j) => j.name === backend).steps = r.jobs
					.find((j) => j.name === backend)
					.steps.filter((s) => s.name !== 'Release/package contract gate');
			},
		],
		[
			'topology',
			(r) => {
				r.jobs[1].name = 'Release/package contracts';
			},
		],
		[
			'missing or unsuccessful',
			(r) => {
				r.jobs = r.jobs.filter((j) => j.name !== summary);
			},
		],
	]) {
		const source = fixture(2, (i) => ({ older: i === 1 }));
		const run = source.runs[0];
		edit(run);
		refreshJobs(source, run);
		expect(invokeCandidate(source, 1)).toContain(reason);
		expect(() => collectCandidate(source)).toThrow(reason);
	}
});

test('mixed workflow does not accept candidate steps on older failed or cancelled runs', () => {
	for (const outcome of ['failure', 'cancelled']) {
		const source = fixture(2, (i) => (i === 1 ? { older: true, outcome } : {}));
		const run = source.runs[0];
		const lane = run.jobs.find((j) => j.name === 'E2E (desktop shard 1/5)');
		lane.steps.find((s) => s.name.startsWith('Functional E2E')).name =
			'Run accessibility then planned functional passes';
		refreshJobs(source, run);
		expect(invokeCandidate(source, 1)).toContain('unexpected step');
	}
});

test('mixed workflow cannot reclassify the anchor, switch inventories on rerun or hide a dropped PR', () => {
	const anchor = fixture(2, (i) => ({ older: i === 0 }));
	expect(invokeCandidate(anchor, 1)).toContain('workflowSha256');
	for (const older of [true, false]) {
		const source = fixture(2, (i) => (i === 1 ? { older, rescue: true } : {}));
		const rerun = sample(1, 2, { older: !older });
		Object.assign(source.runs[0], rerun);
		refreshJobs(source, rerun);
		expect(invokeCandidate(source, 1)).toContain('Mixed workflow');
	}
	const dropped = mixedWindow();
	for (const field of ['listing', 'confirmation', 'runs', 'ledger'])
		dropped[field] = dropped[field].filter((r) => r.id !== delivery + 1);
	dropped.total_count--;
	expect(invokeCandidate(dropped, 1)).toContain('Dropped PR run');
	dropped.allEvents = dropped.allEvents.filter((r) => r.id !== delivery + 1);
	expect(invokeCandidate(dropped, 1)).toContain('Incomplete workflow number audit');
});

test('mixed workflow reconciles supplied identifiers and keeps failed summary timing', () => {
	const source = mixedWindow();
	const first = source.runs.find((r) => r.id === delivery + 1);
	const event = source.allEvents.find((r) => r.id === first.id);
	const gate = first.jobs.find((j) => j.name === summary);
	const report = replay(collectCandidate(source));
	expect(report.intervening.attempts[0]).toMatchObject({
		summaryJob: gate.id,
		summarySeconds: 720,
	});
	first.run_number = event.number + 1;
	expect(invokeCandidate(source, 1)).toContain('workflow number');
	first.run_number = event.number;
	event.created = first.updated_at ?? gate.completed_at;
	expect(invokeCandidate(source, 1)).toContain('event time');
});

test('mixed workflow cannot hide a rescue by omitting first-attempt environment evidence', () => {
	const source = fixture(2, (i) => (i === 1 ? { outcome: 'failure', rescue: true } : {}));
	source.runs[1].environment = null;
	const result = invokeCandidate(source, 3);
	expect(result.misses).toEqual([`Workflow rescue ${delivery + 1}/1 -> ${delivery + 1}/2`]);
	expect(result.intervening.attempts).toHaveLength(2);
});

for (const [name, mutate, reason] of [
	[
		'missing package work',
		(r) => {
			r.jobs.find((j) => j.name === 'Release/package contracts').steps = [];
		},
		'missing steps',
	],
	[
		'all empty',
		(r) => {
			for (const j of r.jobs) j.steps = [];
			r.evidence.lanes = null;
		},
		'missing steps',
	],
	[
		'skipped combined step',
		(r) => {
			r.jobs
				.find((j) => j.name === 'E2E (mobile shard 2/3)')
				.steps.find((s) => s.name.startsWith('Run accessibility')).conclusion = 'skipped';
		},
		'missing step',
	],
	[
		'failed gate step',
		(r) => {
			r.jobs.find((j) => j.name === summary).steps[0].conclusion = 'failure';
		},
		'invalid step',
	],
	[
		'unbound receipt',
		(r) => {
			r.evidence.lanes[0].jobId++;
		},
		'Invalid lane',
	],
	[
		'missing receipt',
		(r) => {
			r.evidence.lanes.pop();
		},
		'lane observations',
	],
	[
		'visual success despite negative scope',
		(r) => {
			r.visual = false;
		},
		'visual',
	],
]) {
	test(`successful rerun rejects ${name} with a valid ledger and seal`, () => {
		const source = fixture(2, (i) => ({ rescue: i === 1 }));
		const run = source.runs[0];
		mutate(run);
		refreshJobs(source, run);
		expect(invokeCandidate(source, 1)).toContain(reason);
		expect(() => collectCandidate(source)).toThrow(reason);
	});
}

test('visual-only rerun excludes verified lanes from receipts and cost', () => {
	const source = fixture(31, (i) => ({ rescue: i === 30 }));
	const [retry, original] = source.runs;
	for (const job of retry.jobs) {
		if (job.name !== visual && job.name !== summary)
			Object.assign(
				job,
				original.jobs.find((j) => j.name === job.name),
				{ id: job.id },
			);
	}
	const stale = retry.evidence.lanes;
	retry.evidence.lanes = [];
	refreshJobs(source, retry);
	const result = invokeCandidate(source, 0);
	expect(result.candidate.attempts.at(-1)).toMatchObject({ runnerSeconds: 60, signals: null });
	retry.evidence.lanes = stale;
	expect(invokeCandidate(source, 1)).toContain('lane observations');
});

test('candidate CLI rejects an incomplete summary even with fresh digests', () => {
	const source = fixture(1);
	const run = source.runs[0];
	run.jobs = run.jobs.filter((j) => j.name !== summary);
	source.ledger.at(-1).jobsSha256 = digest(run.jobs);
	expect(invokeCandidate(source, 1)).toContain(summary);
	expect(() => collectCandidate(source)).toThrow(summary);
});

test('candidate CLI only excludes a carried rerun job after matching the earlier work', () => {
	const source = fixture(2, () => ({ outcome: 'failure', rescue: true }));
	const [rerun, original] = source.runs;
	const job = rerun.jobs[0];
	Object.assign(job, original.jobs[0], { id: job.id });
	source.ledger.at(-1).jobsSha256 = digest(rerun.jobs);
	const result = invokeCandidate(source, 3);
	expect(result.candidate.reruns.total).toBe(2);
	expect(result.misses).toHaveLength(2);
	job.completed_at = job.started_at;
	source.ledger.at(-1).jobsSha256 = digest(rerun.jobs);
	expect(invokeCandidate(source, 1)).toContain('Unmatched carried job');
});

test('candidate CLI refuses changed versions, scope, joins and dropped source membership', () => {
	for (const [reason, mutate] of [
		[
			'workflowSha256',
			(s) => {
				s.runs[0].workflowSha256 = proof;
			},
		],
		[
			'runnerSha256',
			(s) => {
				s.runs[0].runnerSha256 = proof;
			},
		],
		[
			'visual',
			(s) => {
				s.runs[0].visual = false;
			},
		],
		[
			'Mixed evidence',
			(s) => {
				s.runs[0].evidence.run_attempt++;
			},
		],
		[
			'Invalid lane',
			(s) => {
				s.runs[0].evidence.lanes[1].a11y = 1;
			},
		],
		[
			'Invalid lane',
			(s) => {
				s.runs[0].evidence.lanes[1].observed = proof;
			},
		],
		[
			'Dropped PR',
			(s) => {
				s.listing.pop();
				s.confirmation.pop();
				s.total_count--;
			},
		],
		[
			'ledger',
			(s) => {
				s.runs.pop();
			},
		],
	]) {
		const source = fixture(2);
		mutate(source);
		expect(invokeCandidate(source, 1)).toContain(reason);
	}
});

test('candidate CLI reports missing attribution and execution evidence as unknown, not zero', () => {
	const source = fixture();
	const row = source.runs[0];
	row.evidence.infrastructure = null;
	row.evidence.retryOnly = null;
	row.evidence.lanes = null;
	row.visual = null;
	source.mixed = null;
	source.coverage.complete = false;
	const result = invokeCandidate(source, 2);
	expect(result.decision).toBe('pending');
	expect(result.candidate.first.infrastructure).toMatchObject({
		known: 30,
		unknown: 1,
		rate: null,
	});
	expect(result.candidate.firstRelevant.unknown).toBe(1);
	expect(result.pending).toContain('Missing paired mixed trial');
});

test('candidate collection reconciles paginated listing totals and numbers', () => {
	const pages = [1, 2].map((page) => ({ page, total_count: 2, workflow_runs: [{ id: page }] }));
	expect(listingPages(pages)).toEqual([{ id: 1 }, { id: 2 }]);
	expect(() => listingPages(pages.slice(0, 1))).toThrow('Incomplete');
	expect(() => listingPages(pages.reverse())).toThrow('Inconsistent');
});

test('candidate compares paired affected starts only on matching trees, cases and affected sets', () => {
	const source = fixture();
	source.mixed.ordered.firstRelevantMs = source.mixed.native.firstRelevantMs;
	expect(invokeCandidate(source, 3).misses).toContain('No earlier affected start');
	source.mixed.ordered.firstRelevantMs--;
	source.mixed.ordered.affected = digest('different');
	expect(invokeCandidate(source, 1)).toContain('Unmatched mixed trial');
});

const afterCreation = (run, seconds) =>
	new Date(Date.parse(run.created_at) + seconds * 1000).toISOString();

for (const seconds of [-1, 2, 900, 500000]) {
	test(`first run start ${seconds}s contradicts creation, execution or completion`, () => {
		const source = fixture(2);
		const run = source.runs[0];
		for (const record of [run, source.listing.at(-1), source.confirmation.at(-1)])
			record.run_started_at = afterCreation(run, seconds);
		expect(invokeCandidate(source, 1)).toContain('attempt start');
	});
}

test('delayed first start retains creation latency and cannot be hidden by a rerun', () => {
	const source = fixture(2, (i) => ({ rescue: i === 1 }));
	const first = source.runs[1];
	first.run_started_at = afterCreation(first, 1);
	expect(invokeCandidate(source, 2).candidate.seconds.median).toBe(720);
	first.run_started_at = afterCreation(first, 900);
	expect(invokeCandidate(source, 1)).toContain('attempt start');
});

for (const [name, index] of [
	['rerun', 0],
	['first', 1],
	['control', 3],
]) {
	test(`contradictory job checkout on ${name} invalidates the sealed attempt`, () => {
		const source = fixture(2, (i) => ({ rescue: i === 1 }));
		const run = source.runs[index];
		run.jobs.find((j) => j.name === 'E2E (desktop shard 1/5)').checkoutSha = run.head_sha;
		refreshJobs(source, run);
		expect(invokeCandidate(source, 1)).toContain('checkout');
	});
}

for (const ms of [-9000, '80000', 20000, 80000, 900000]) {
	test(`functional aggregate cannot invent an unexpected end at ${ms} ms (${typeof ms})`, () => {
		const source = fixture(2);
		source.runs[0].evidence.functional = { reports: 8, recovered: false, firstUnexpectedEndMs: ms };
		expect(invokeCandidate(source, 1)).toContain('functional');
	});
}

for (const [name, change] of [
	[
		'hit after sole failure',
		(l, _f, r) => {
			l.firstRelevant = afterCreation(r, 180);
		},
	],
	[
		'denied recovery',
		(_l, f) => {
			f.recovered = false;
		},
	],
	[
		'changed failure time',
		(_l, f) => {
			f.firstUnexpectedEndMs++;
		},
	],
	[
		'nonfunctional failure outside desktop one',
		(l) => {
			l.failures = 0;
			l.hits = 0;
		},
	],
	[
		'earlier execution contradiction',
		(_l, f) => {
			f.firstExecutedMs = 90000;
		},
	],
]) {
	test(`functional evidence rejects ${name}`, () => {
		const source = fixture(2);
		const run = source.runs[0];
		const lane = run.evidence.lanes[1];
		Object.assign(lane, {
			hits: 1,
			failures: 1,
			recovered: true,
			firstRelevant: afterCreation(run, 70),
			firstFailure: afterCreation(run, 80),
		});
		run.evidence.retryOnly = true;
		const functional = { reports: 8, recovered: true, firstUnexpectedEndMs: 80000 };
		run.evidence.functional = functional;
		change(lane, functional, run);
		expect(invokeCandidate(source, 1)).toContain('functional');
	});
}

function browserSample(outcome = 'success', rescue = false) {
	const source = fixture(outcome === 'success' ? 31 : 32, (i) =>
		i === 1 ? { outcome, rescue } : {},
	);
	source.review.investigated = true;
	const run = source.runs.find((r) => r.id === delivery + 1);
	const { evidence } = run;
	const functional = {
		reports: 8,
		recovered: false,
		observedFlaky: 0,
		observedUnexpected: 0,
		observedRetries: 0,
	};
	evidence.functional = functional;
	const lane = evidence.lanes[1];
	const job = run.jobs.find((j) => j.id === lane.jobId);
	const step = job.steps.find((s) => s.name.startsWith('Run accessibility'));
	return { source, run, evidence, functional, lane, job, step };
}

function recordMiss({ run, evidence, lane, functional }, offset = 0) {
	Object.assign(lane, {
		failures: 1,
		misses: 1,
		recovered: true,
		firstFailure: afterCreation(run, offset + 70),
	});
	evidence.retryOnly = true;
	Object.assign(functional, {
		recovered: true,
		observedFlaky: 1,
		observedRetries: 1,
		firstExecutedMs: (offset + 65) * 1000,
		firstUnexpectedEndMs: null,
	});
}

for (const rerun of [false, true]) {
	test(`functional execution cannot follow a known lane failure with no aggregate end (rerun ${rerun})`, () => {
		const sample = browserSample('success', rerun);
		recordMiss(sample, rerun ? 1000 : 0);
		const { source, functional } = sample;
		const result = invokeCandidate(source, 0);
		const row = result.candidate.attempts.find(
			(r) => r.id === delivery + 1 && r.run_attempt === (rerun ? 2 : 1),
		);
		expect(row.signals.firstFunctionalFailure).toBe(rerun ? 1070 : 70);
		functional.firstExecutedMs += 10000;
		expect(invokeCandidate(source, 1)).toContain('functional');
		expect(() => collectCandidate(source)).toThrow('functional');
	});
}

test('functional execution can follow accessibility but not the subsequent functional failure', () => {
	const sample = browserSample('failure');
	sample.lane = sample.evidence.lanes[0];
	recordMiss(sample);
	Object.assign(sample.lane, {
		firstFailure: afterCreation(sample.run, 60),
		firstFunctionalFailure: afterCreation(sample.run, 70),
	});
	const result = invokeCandidate(sample.source, 0);
	expect(result.candidate.firstFailure.median).toBe(60);
	sample.functional.firstExecutedMs = 75000;
	expect(invokeCandidate(sample.source, 1)).toContain('functional');
});

test('complete reports constrain the known subset of lane receipts, not just complete shadows', () => {
	const sample = browserSample('failure');
	recordMiss(sample);
	sample.evidence.lanes.pop();
	expect(invokeCandidate(sample.source, 2).pending).toContain(
		`${delivery + 1}/1: lane observations`,
	);
	sample.functional.firstExecutedMs = 75000;
	expect(invokeCandidate(sample.source, 1)).toContain('functional');
});

test('partial minima may omit an early failure, but cannot predate all observed lane failures', () => {
	const sample = browserSample('failure');
	recordMiss(sample);
	const { source, functional } = sample;
	Object.assign(functional, {
		reports: 7,
		recovered: null,
		observedFlaky: 0,
		observedRetries: 0,
		firstExecutedMs: 75000,
	});
	expect(invokeCandidate(source, 2).candidate.first.functionalRecovery.rate).toBeNull();
	Object.assign(functional, {
		firstExecutedMs: 60000,
		firstUnexpectedEndMs: 65000,
		recovered: true,
		observedFlaky: 1,
		observedRetries: 1,
	});
	expect(invokeCandidate(source, 1)).toContain('functional');
});

for (const outcome of ['failure', 'cancelled']) {
	test(`clean browser receipts cannot acquire a recovery from a ${outcome} workflow`, () => {
		const { source, evidence, functional } = browserSample(outcome);
		expect(invokeCandidate(source, 0).candidate.first.functionalRecovery.affected).toBe(0);
		evidence.retryOnly = true;
		Object.assign(functional, { recovered: true, observedFlaky: 1, observedRetries: 1 });
		expect(invokeCandidate(source, 1)).toContain('functional');
		expect(() => collectCandidate(source)).toThrow('functional');
	});
}

test('failed workflow cannot mask an unexpected outcome after successful functional steps', () => {
	const { source, functional } = browserSample('failure');
	functional.observedUnexpected = 1;
	expect(invokeCandidate(source, 1)).toContain('functional');
});

test('successful browser step cannot contain an unrecovered miss even if its job later failed', () => {
	const { source, run, job, lane } = browserSample('failure');
	job.conclusion = 'failure';
	refreshJobs(source, run);
	Object.assign(lane, { failures: 1, misses: 1, firstFailure: afterCreation(run, 70) });
	expect(invokeCandidate(source, 1)).toContain('Unrecovered');
});

test('browser recovery cannot disappear behind a failed summary or an incomplete lane list', () => {
	const sample = browserSample('failure');
	recordMiss(sample);
	expect(invokeCandidate(sample.source, 0).candidate.first.functionalRecovery.affected).toBe(1);
	Object.assign(sample.functional, { recovered: false, observedFlaky: 0 });
	expect(invokeCandidate(sample.source, 1)).toContain('functional');
	sample.evidence.lanes.pop();
	expect(invokeCandidate(sample.source, 1)).toContain('functional');
});

test('failed functional step may be terminal after retries but cannot spend a single failure twice', () => {
	const { source, run, job, step, lane, functional, evidence } = browserSample('failure');
	job.conclusion = step.conclusion = 'failure';
	refreshJobs(source, run);
	Object.assign(lane, { failures: 1, misses: 1, firstFailure: afterCreation(run, 70) });
	Object.assign(functional, {
		observedUnexpected: 1,
		observedRetries: 2,
		firstUnexpectedEndMs: 70000,
	});
	expect(invokeCandidate(source, 0).candidate.first.functionalRecovery.affected).toBe(0);
	lane.recovered = evidence.retryOnly = functional.recovered = true;
	functional.observedFlaky = 1;
	expect(invokeCandidate(source, 1)).toContain('functional');
});

test('multiple retries need not mean multiple flaky tests, but each flaky test requires a failure', () => {
	const sample = browserSample();
	recordMiss(sample);
	sample.functional.observedRetries = 5;
	expect(invokeCandidate(sample.source, 0).candidate.first.functionalRecovery.affected).toBe(1);
	sample.functional.observedFlaky = 2;
	expect(invokeCandidate(sample.source, 1)).toContain('functional');
	sample.lane.failures = sample.lane.misses = 2;
	sample.functional.observedRetries = 1;
	expect(invokeCandidate(sample.source, 1)).toContain('functional');
});

test('two distinct recovered lanes require at least two flaky outcomes in complete reports', () => {
	const sample = browserSample('failure');
	recordMiss(sample);
	sample.lane = sample.evidence.lanes[2];
	recordMiss(sample);
	sample.functional.observedRetries = 3;
	expect(invokeCandidate(sample.source, 1)).toContain('functional');
	sample.functional.observedFlaky = 2;
	expect(invokeCandidate(sample.source, 0).candidate.first.functionalRecovery.affected).toBe(1);
});

test('partial reports may prove recovery but cannot create failures absent from complete lanes', () => {
	const sample = browserSample('failure');
	recordMiss(sample);
	sample.functional.reports = 6;
	expect(invokeCandidate(sample.source, 2).candidate.first.functionalRecovery.affected).toBe(1);
	sample.functional.observedFlaky = sample.functional.observedRetries = 2;
	expect(invokeCandidate(sample.source, 1)).toContain('functional');
});

test('partial counts and first failure must be possible for the same reported lanes', () => {
	const sample = browserSample('failure');
	recordMiss(sample);
	const { source, functional, evidence, run } = sample;
	Object.assign(evidence.lanes[2], {
		failures: 2,
		misses: 2,
		recovered: true,
		firstFailure: afterCreation(run, 75),
	});
	Object.assign(functional, {
		reports: 1,
		observedFlaky: 2,
		observedRetries: 2,
		firstUnexpectedEndMs: 75000,
	});
	expect(invokeCandidate(source, 2).candidate.first.functionalRecovery.affected).toBe(1);
	functional.firstUnexpectedEndMs = 70000;
	expect(invokeCandidate(source, 1)).toContain('functional');
});

test('explicit missing lane names bind partial execution timing and recovery', () => {
	const sample = browserSample('failure');
	recordMiss(sample);
	const { source, functional } = sample;
	Object.assign(functional, {
		reports: 7,
		missing: ['desktop-2'],
		recovered: null,
		observedFlaky: 0,
		observedRetries: 0,
		firstExecutedMs: 75000,
	});
	expect(invokeCandidate(source, 2).candidate.first.functionalRecovery.rate).toBeNull();
	functional.missing = ['mobile-1'];
	expect(invokeCandidate(source, 1)).toContain('functional');
});

test('earlier aggregate end still informs first failure when a shadow is absent', () => {
	const sample = browserSample('failure');
	recordMiss(sample);
	sample.evidence.lanes.pop();
	Object.assign(sample.functional, {
		firstUnexpectedEndMs: 66000,
		observedFlaky: 2,
		observedRetries: 2,
	});
	expect(invokeCandidate(sample.source, 2).candidate.firstFailure.median).toBe(66);
});

test('a failed summary cannot turn a successful job with a skipped browser step into missing coverage', () => {
	const { source, run, evidence, step, functional } = browserSample('failure');
	step.conclusion = 'skipped';
	evidence.lanes.splice(1, 1);
	Object.assign(functional, { reports: 7, recovered: null });
	refreshJobs(source, run);
	expect(invokeCandidate(source, 1)).toContain('functional step');
});

test('failed rerun validates successful functional passes independently of both prior successes', () => {
	const source = fixture(31, (i) => (i === 1 ? { rescue: true, third: 'failure' } : {}));
	const run = source.runs.find((r) => r.run_attempt === 3);
	run.evidence.functional = { reports: 8, recovered: false, observedUnexpected: 0 };
	expect(invokeCandidate(source, 0).candidate.reruns.failure.affected).toBe(1);
	run.evidence.functional.observedUnexpected = 1;
	expect(invokeCandidate(source, 1)).toContain('functional');
});

test('accessibility-only recovery does not permit a functional recovery on a failed workflow', () => {
	const { source, evidence, run, functional } = browserSample('failure');
	Object.assign(evidence.lanes[0], { firstFailure: afterCreation(run, 60), recovered: true });
	evidence.retryOnly = true;
	functional.firstExecutedMs = 65000;
	expect(invokeCandidate(source, 0).candidate.first.functionalRecovery.affected).toBe(0);
	Object.assign(functional, { recovered: true, observedFlaky: 1, observedRetries: 1 });
	expect(invokeCandidate(source, 1)).toContain('functional');
});

test('accessibility recovery is a test failure but not a functional retry or priority hit', () => {
	const source = fixture();
	const run = source.runs[0];
	const lane = run.evidence.lanes[0];
	lane.firstFailure = afterCreation(run, 65);
	lane.recovered = true;
	run.evidence.retryOnly = true;
	run.evidence.functional = { reports: 8, recovered: false, firstUnexpectedEndMs: null };
	source.review.investigated = true;
	const result = invokeCandidate(source, 0);
	expect(result.candidate.firstFailure.median).toBe(65);
	expect(result.candidate.priority).toEqual({ hits: 0, misses: 0, unscored: 0 });
	expect(result.candidate.first.functionalRecovery.affected).toBe(0);
	expect(result.candidate.first.retryOnly.affected).toBe(1);
	lane.firstFailure = afterCreation(run, 120);
	expect(invokeCandidate(source, 1)).toContain('accessibility');
});

test('same trial run cannot establish earlier ordering under distinct digests', () => {
	const source = fixture();
	source.mixed.native.id = '123';
	source.mixed.ordered.id = 123;
	expect(invokeCandidate(source, 1)).toContain('Unmatched mixed trial');
});

test('functional timestamp is relative to this execution, not a carried browser pass', () => {
	const source = fixture(2, (i) => ({ rescue: i === 1 }));
	const retry = source.runs[0];
	retry.evidence.functional = { reports: 8, recovered: false, firstExecutedMs: 80000 };
	expect(invokeCandidate(source, 1)).toContain('functional timestamp');
});

test('same lane can report an earlier accessibility failure and a later functional hit', () => {
	const source = fixture();
	const run = source.runs[0];
	Object.assign(run.evidence.lanes[0], {
		firstFailure: afterCreation(run, 65),
		firstFunctionalFailure: afterCreation(run, 90),
		failures: 1,
		hits: 1,
		recovered: true,
	});
	run.evidence.retryOnly = true;
	run.evidence.functional = { reports: 8, recovered: true, firstUnexpectedEndMs: 90000 };
	source.review.investigated = true;
	const result = invokeCandidate(source, 0);
	expect(result.candidate.attempts.at(-1).signals).toMatchObject({
		firstFailure: 65,
		firstFunctionalFailure: 90,
		firstRelevant: 80,
		hits: 1,
		misses: 0,
	});
});

test('candidate distinguishes unscored recovery, known miss and a reviewed rate increase', () => {
	const source = fixture();
	const { evidence, created_at } = source.runs[0];
	const lane = evidence.lanes[1];
	lane.firstFailure = new Date(Date.parse(created_at) + 254056).toISOString();
	lane.recovered = true;
	lane.failures = 1;
	evidence.retryOnly = true;
	for (const l of evidence.lanes) {
		l.predicted = null;
		l.firstRelevant = null;
	}
	const unscored = invokeCandidate(source, 2);
	expect(unscored.candidate.attempts.at(-1).signals).toMatchObject({
		firstRelevant: null,
		firstFailure: 254.056,
		hits: null,
		misses: null,
		unscored: 1,
	});
	expect(unscored.increases).toContain('first.retryOnly');
	for (const l of evidence.lanes) l.predicted = ['other.spec.ts'];
	evidence.lanes[0].firstRelevant = new Date(Date.parse(created_at) + 100000).toISOString();
	lane.misses = 1;
	source.review.investigated = true;
	const reviewed = invokeCandidate(source, 0);
	expect(reviewed.candidate.priority).toEqual({ hits: 0, misses: 1, unscored: 0 });
	source.review.lostSignal = true;
	expect(invokeCandidate(source, 3).misses).toContain('New flake or lost signal');
});

test('candidate docs skip includes packaging, excludes impact and cannot hide a missing group', () => {
	const source = fixture(2);
	const run = source.runs[0];
	run.code = false;
	run.visual = false;
	run.evidence = null;
	for (const job of run.jobs) {
		if (job.name === 'Change detection') job.steps = job.steps.slice(0, 3);
		else if (job.name !== summary) {
			job.conclusion = 'skipped';
			job.steps = [];
		}
	}
	source.ledger.at(-1).jobsSha256 = digest(run.jobs);
	const result = invokeCandidate(source, 2);
	expect(result.candidate.count).toBe(1);
	expect(result.candidate.first.eligible).toBe(1);
	run.jobs = run.jobs.filter((j) => j.name !== 'Release/package contracts');
	source.ledger.at(-1).jobsSha256 = digest(run.jobs);
	expect(invokeCandidate(source, 1)).toContain('missing or unsuccessful');
});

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
