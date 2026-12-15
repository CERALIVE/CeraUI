import assert from 'node:assert/strict';
import { combined, inventoryDigest, matchesRollout, versions } from './pr-timing-inventory.mjs';
import { digest, windowQuery } from './pr-timing-snapshot.mjs';

const delivery = 49603487855;
const oldest = 49316071409;
const firstsDigest = '8ef2735dccda2d20140f8847dc90397d41092d9e4a4c23098235ad7625f9f263';
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const flag = (value) => typeof value === 'boolean';
const timestamp = (value) => {
	assert(
		typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(value),
		'Expected UTC timestamp',
	);
	const ms = Date.parse(value);
	assert(
		new Date(ms).toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z')),
		'Invalid UTC date',
	);
	return ms;
};
const order = (a, b) => timestamp(a.created_at) - timestamp(b.created_at) || a.id - b.id;
const key = (row) => `${row.id}/${row.run_attempt}`;
const outcomes = new Set([
	'success',
	'failure',
	'cancelled',
	'timed_out',
	'action_required',
	'neutral',
	'skipped',
	'stale',
	'startup_failure',
	null,
]);

// A delivery PR can use a new workflow before other PRs inherit it.
// Pick one graph per run, independently of admission to either sample.
function classify(first, position) {
	const older = position > 0 && first.workflowSha256 === versions.control.workflowSha256;
	const graph = position < 0 || older ? 'control' : 'candidate';
	if (position < 0) return { graph, arm: 'control' };
	if (older) return { graph, arm: 'intervening', reason: 'older-workflow' };
	if (
		!sha(first.tested_sha) ||
		!hash(first.environment) ||
		Object.keys(versions.candidate).some((field) => first[field] == null)
	)
		return { graph, arm: 'intervening', reason: 'unverified-version' };
	return { graph, arm: 'candidate' };
}

function enumerate(source) {
	const { query, listing, confirmation, total_count, truncated, origin, runs, ledger } = source;
	assert(origin === 'hosted' || origin === 'fixture', 'Invalid provenance');
	for (const field of ['repo', 'workflow', 'event'])
		assert(query[field] === windowQuery[field], `Invalid query ${field}`);
	assert(
		query.created === '>=2026-12-14' ||
			(source.coverage?.complete === false &&
				query.created === '2026-12-14T00:00:00Z..2026-12-15T17:31:48Z'),
		'Changed observation window',
	);
	assert(
		truncated === false &&
			Array.isArray(listing) &&
			total_count === listing.length &&
			new Set(listing.map((l) => l.id)).size === total_count,
		'Incomplete listing',
	);
	const sorted = [...listing].sort(order);
	const confirmed = Array.isArray(confirmation) && [...confirmation].sort(order);
	assert(confirmed && digest(sorted) === digest(confirmed), 'Listing changed during preservation');
	const boundary = sorted.findIndex((l) => l.id === delivery);
	const start = sorted.findIndex((l) => l.id === oldest);
	assert(start >= 0 && boundary > start, 'Missing control or delivery boundary');
	const anchor = sorted[boundary];
	assert(
		anchor.created_at === '2026-12-15T17:31:48Z' &&
			anchor.head_sha === '0b802cc651fbf8ba9bfe405fc0fb4bef177f6e8b',
		'Wrong delivery',
	);
	if (source.allEvents) {
		const all = [...source.allEvents].sort((a, b) => a.number - b.number);
		assert(
			new Set(all.map((r) => r.id)).size === all.length &&
				all[0]?.id === oldest &&
				all.every(
					(r, i) =>
						positive(r.id) && r.number === 2323 + i && ['push', 'pull_request'].includes(r.event),
				) &&
				all[60]?.id === delivery,
			'Incomplete workflow number audit',
		);
		const ids = all
			.filter((r) => r.event === 'pull_request')
			.map((r) => r.id)
			.sort();
		assert.deepEqual(
			ids,
			sorted
				.slice(start)
				.map((r) => r.id)
				.sort(),
			'Dropped PR run',
		);
	}
	const attempts = new Map(runs.map((run) => [key(run), run]));
	const events = new Map(source.allEvents?.map((event) => [event.id, event]));
	assert(attempts.size === runs.length, 'Duplicate attempt');
	const receipts = new Map(ledger.map((row) => [key(row), row]));
	assert(receipts.size === ledger.length && ledger.length === runs.length, 'Incomplete ledger');
	const records = [];
	const transition = [];
	const jobIds = new Set();
	for (const [i, row] of sorted.entries()) {
		assert(
			positive(row.id) &&
				sha(row.head_sha) &&
				positive(row.run_attempt) &&
				row.event === query.event &&
				row.path === `.github/workflows/${query.workflow}` &&
				outcomes.has(row.conclusion) &&
				(row.status === 'completed') === (row.conclusion !== null) &&
				timestamp(row.updated_at) >= timestamp(row.created_at),
			`Invalid listing ${row.id}`,
		);
		if (i < start && timestamp(row.updated_at) < timestamp(sorted[start].created_at)) continue;
		assert(row.run_attempt <= runs.length, `Missing attempts for ${row.id}`);
		let previous = timestamp(row.created_at);
		const event = events.get(row.id);
		if (event?.created != null)
			assert(timestamp(event.created) === previous, `Mixed event time ${row.id}`);
		const first = attempts.get(`${row.id}/1`);
		assert(first, `Missing or mixed attempt ${row.id}/1`);
		const classification = classify(first, i - boundary);
		let checkout;
		const earlier = new Map();
		for (let n = 1; n <= row.run_attempt; n++) {
			const id = `${row.id}/${n}`;
			const run = attempts.get(id);
			const receipt = receipts.get(id);
			assert(
				run &&
					run.id === row.id &&
					run.run_attempt === n &&
					run.event === row.event &&
					run.head_sha === row.head_sha &&
					run.created_at === row.created_at &&
					run.latest?.run_attempt === row.run_attempt &&
					run.latest.conclusion === row.conclusion &&
					outcomes.has(run.conclusion) &&
					Array.isArray(run.jobs) &&
					(n !== row.run_attempt
						? run.conclusion !== null
						: run.conclusion === row.conclusion && run.run_started_at === row.run_started_at),
				`Missing or mixed attempt ${id}`,
			);
			assert(
				receipt?.id === row.id &&
					receipt.run_attempt === n &&
					receipt.conclusion === run.conclusion &&
					receipt.jobsSha256 === digest(run.jobs),
				`Attempt ledger mismatch ${id}`,
			);
			const started = timestamp(run.run_started_at ?? (n === 1 ? row.created_at : null));
			const since = n === 1 ? timestamp(row.created_at) : started;
			assert(
				started >= previous && started <= timestamp(row.updated_at),
				`Invalid attempt start ${id}`,
			);
			for (const entry of [row, run]) {
				if (entry.run_number != null && event)
					assert(entry.run_number === event.number, `Mixed workflow number ${id}`);
				if (entry.workflow_id != null)
					assert(entry.workflow_id === 223848736, `Mixed workflow ID ${id}`);
			}
			if (run.path != null) assert(run.path === row.path, `Mixed workflow path ${id}`);
			for (const [field, expected] of Object.entries(versions[classification.graph])) {
				assert(run[field] === first[field], `Mixed ${field} ${id}`);
				if (run[field] == null && expected !== null) continue;
				assert(run[field] === expected, `Incompatible ${field} ${id}`);
			}
			if (classification.reason === 'older-workflow') {
				assert(
					run.evidence?.lanes == null ||
						(Array.isArray(run.evidence.lanes) && !run.evidence.lanes.length),
					`Unexpected candidate lane receipts ${id}`,
				);
			}
			for (const field of ['code', 'visual', 'tested_sha']) {
				if (run[field] != null && first[field] != null)
					assert(run[field] === first[field], `Mixed ${field} ${id}`);
			}
			previous = started;
			checkout ??= run.tested_sha;
			if (run.tested_sha != null) assert(checkout === run.tested_sha, `Mixed checkout ${id}`);
			for (const job of run.jobs) {
				assert(
					!jobIds.has(job.id) &&
						(job.run_id == null || job.run_id === row.id) &&
						(job.run_attempt == null || job.run_attempt === n) &&
						outcomes.has(job.conclusion) &&
						Array.isArray(job.steps),
					`Mixed job for ${id}`,
				);
				jobIds.add(job.id);
				if (job.checkoutSha != null) {
					checkout ??= job.checkoutSha;
					assert(
						sha(job.checkoutSha) && job.checkoutSha === checkout,
						`Mixed checkout ${id}: ${job.name}`,
					);
				}
				if (n === 1 && job.started_at != null && job.conclusion !== 'skipped')
					assert(timestamp(job.started_at) >= started, `Invalid attempt start ${id}: ${job.name}`);
				// Rerun-failed can return earlier jobs with fresh GitHub IDs.
				// Exclude only a proven carry, never an unrelated earlier span.
				const work = digest([job.conclusion, job.started_at, job.completed_at, job.steps]);
				if (n > 1 && Date.parse(job.started_at) < since)
					assert(earlier.get(job.name) === work, `Unmatched carried job ${id}: ${job.name}`);
				earlier.set(job.name, work);
				if (job.completed_at && job.conclusion !== 'skipped') {
					const completed = timestamp(job.completed_at);
					assert(completed <= timestamp(row.updated_at), `Job after last update ${id}`);
					previous = Math.max(previous, completed);
				}
				if (run.conclusion === 'success' && job.conclusion !== 'skipped') {
					assert(
						timestamp(job.completed_at) >= timestamp(job.started_at) &&
							new Set(job.steps.map((s) => s.number)).size === job.steps.length &&
							job.steps.every((s) => positive(s.number)),
						`Invalid job span or step number ${id}`,
					);
					for (const step of job.steps) {
						if (step.conclusion === 'skipped') continue;
						timestamp(step.started_at);
						timestamp(step.completed_at);
					}
				}
			}
			const record = { run, since, ...classification, context: i < start };
			records.push(record);
			if (classification.reason === 'older-workflow' && event?.number < 2398) {
				const identity = [event.id, event.number, event.event, event.created];
				transition.push({
					record,
					fingerprint: digest([row, confirmed[i], identity, run, receipt]),
				});
			}
		}
	}
	assert(records.length === runs.length, 'Unexpected attempt outside listing');
	if (origin === 'hosted') {
		const firsts = records.filter(
			(x) => x.arm === 'control' && !x.context && x.run.run_attempt === 1,
		);
		assert(
			digest(firsts.map(({ run: r }) => [r.id, r.head_sha, r.created_at, r.conclusion])) ===
				firstsDigest,
			'Immediate control membership changed',
		);
		for (const id of [49369066011, 49362860071])
			assert(attempts.get(`${id}/2`)?.conclusion === 'success', `Missing control rerun ${id}`);
		const delivered = attempts.get(`${delivery}/1`);
		assert(
			delivered.conclusion === 'success' &&
				delivered.tested_sha === 'd70120d86e3c86511406d32e98389ddd9f8d4a94',
			'Changed delivery attempt',
		);
	}
	// Use only recomputed fingerprints. A partial roster, later rerun or
	// changed checkout cannot inherit the reviewed transition's exception.
	const push = events.get(49652924054);
	const verified = matchesRollout(
		transition.map((t) => t.fingerprint),
		push,
	);
	if (verified) {
		for (const { record } of transition) record.auditOnly = true;
	}
	return { records, unverifiedRollout: Boolean(push) && !verified };
}

function browserWork(active, arm, evidence) {
	assert(evidence?.lanes == null || Array.isArray(evidence.lanes), 'Invalid lane observations');
	const work = [];
	for (const job of active) {
		if (!job.name.startsWith('E2E (')) continue;
		const steps = job.steps.filter(
			(s) =>
				s.conclusion !== 'skipped' &&
				(arm === 'candidate' ? s.name === combined : s.name.startsWith('Functional E2E')),
		);
		if (!steps.length && job.conclusion !== 'success') continue;
		assert(steps.length === 1, `Missing or duplicate functional step ${job.id}`);
		const [step] = steps;
		const passed = step.conclusion === 'success';
		assert(job.conclusion !== 'success' || passed, `Inconsistent functional step ${job.id}`);
		const lane = arm === 'candidate' ? evidence?.lanes?.find((l) => l.jobId === job.id) : null;
		// The shadow includes accessibility in firstFailure, not in failures.
		const functionalEnd =
			lane?.firstFunctionalFailure ?? (lane?.failures ? lane.firstFailure : null);
		// If both passes failed and the step failed, the recovery could
		// have been accessibility alone. Do not credit it to functional.
		const recovered = Boolean(
			lane?.recovered && functionalEnd && (passed || functionalEnd === lane.firstFailure),
		);
		const [, project, shard] = /^E2E \((desktop|mobile) shard (\d+)\//.exec(job.name);
		work.push({
			job,
			step,
			passed,
			lane,
			functionalEnd,
			recovered,
			project,
			name: `${project}-${shard}`,
		});
	}
	return work;
}

function signal(run, work, evidence, missing) {
	const lanes = evidence?.lanes;
	if (lanes == null) {
		if (work.length) missing('lane observations');
		return null;
	}
	assert(
		Array.isArray(lanes) && lanes.length === work.filter(({ lane }) => lane).length,
		'Invalid lane observations',
	);
	if (lanes.length < work.length) {
		assert(run.conclusion !== 'success', 'Incomplete lane observations');
		missing('lane observations');
	}
	if (!lanes.length) return null;
	const plans = new Map();
	const assignments = new Set();
	const starts = [];
	const ends = [];
	const functionalEnds = [];
	let hits = 0;
	let misses = 0;
	let unscored = 0;
	for (const { job, lane, step, passed, functionalEnd, project } of work) {
		if (!lane) continue;
		assert(
			hash(lane.planDigest) &&
				hash(lane.assigned) &&
				(lane.observed == null || lane.assigned === lane.observed) &&
				lane.a11y === Number(job.name === 'E2E (desktop shard 1/5)') &&
				(lane.reason === null || (typeof lane.reason === 'string' && lane.reason.trim())) &&
				flag(lane.recovered) &&
				[lane.hits, lane.misses, lane.failures].every((n) => Number.isSafeInteger(n) && n >= 0),
			`Invalid lane evidence ${job.id}`,
		);
		if (lane.observed == null) missing(`executed membership ${job.id}`);
		assert(!assignments.has(lane.assigned), `Duplicate lane membership ${job.id}`);
		assignments.add(lane.assigned);
		const plan = digest([lane.planDigest, lane.predicted, lane.reason]);
		assert(!plans.has(project) || plans.get(project) === plan, `Mixed plans ${job.id}`);
		plans.set(project, plan);
		if (lane.predicted === null) {
			assert(
				!lane.hits && !lane.misses && lane.firstRelevant === null,
				'Scored unknown prediction',
			);
			unscored += lane.failures;
		} else {
			assert(
				Array.isArray(lane.predicted) &&
					lane.predicted.every((p) => typeof p === 'string' && p.trim()) &&
					lane.reason === null &&
					lane.hits + lane.misses === lane.failures,
				'Invalid priority accounting',
			);
			if (lane.predicted.length === 0) assert(lane.firstRelevant === null && !lane.hits);
		}
		assert((functionalEnd !== null) === lane.failures > 0, 'Invalid functional failure count');
		const accessibilityFirst = lane.firstFailure !== null && lane.firstFailure !== functionalEnd;
		if (accessibilityFirst) {
			assert(lane.a11y === 1, 'Nonfunctional failure outside accessibility lane');
			for (const next of [lane.firstRelevant, functionalEnd])
				if (next !== null)
					assert(timestamp(lane.firstFailure) <= timestamp(next), 'Invalid accessibility ordering');
		}
		if (lane.hits && !lane.misses)
			assert(
				timestamp(lane.firstRelevant) <= timestamp(functionalEnd),
				'Impossible functional hit',
			);
		if (passed && lane.firstFailure !== null) assert(lane.recovered, 'Unrecovered lane failure');
		for (const [time, values] of [
			[lane.firstRelevant, starts],
			[lane.firstFailure, ends],
			[functionalEnd, functionalEnds],
		]) {
			if (time === null) continue;
			const ms = timestamp(time);
			assert(
				ms >= timestamp(step.started_at) && ms < timestamp(step.completed_at) + 1000,
				`Signal outside browser step ${job.id}`,
			);
			values.push((ms - timestamp(run.created_at)) / 1000);
		}
		assert(
			(!lane.failures || lane.firstFailure !== null) &&
				(!lane.hits || lane.firstRelevant !== null) &&
				(!lane.recovered || (lane.firstFailure !== null && evidence.retryOnly === true)),
			`Contradictory signal ${job.id}`,
		);
		hits += lane.hits;
		misses += lane.misses;
	}
	if (work.every((w) => w.passed) && lanes.some((l) => l.predicted?.length) && !starts.length)
		missing('affected start');
	return {
		firstRelevant: starts.length ? Math.min(...starts) : null,
		firstFailure: ends.length ? Math.min(...ends) : null,
		firstFunctionalFailure: functionalEnds.length ? Math.min(...functionalEnds) : null,
		functionalRecovery:
			work.some((w) => w.recovered) ||
			(work.some((w) => !w.lane || (w.functionalEnd && w.lane.recovered)) ? null : false),
		hits: lanes.every((l) => l.predicted === null) ? null : hits,
		misses: lanes.every((l) => l.predicted === null) ? null : misses,
		unscored,
		unknownPrediction: lanes.filter((l) => l.predicted === null).length,
		fallback: [...new Set(lanes.map((l) => l.reason).filter(Boolean))],
	};
}

// Reports are aggregated, not indexed by lane. A partial minimum may be
// later than a known signal only if that lane could have been omitted.
function reportCoverage(run, work, functional) {
	const { reports, firstExecutedMs, firstUnexpectedEndMs } = functional;
	const excluded = new Set(functional.missing ?? []);
	if (functional.missing != null) {
		assert(
			Array.isArray(functional.missing) &&
				excluded.size === functional.missing.length &&
				excluded.size + reports === 8 &&
				[...excluded].every(
					(name) => typeof name === 'string' && /^(desktop-[1-5]|mobile-[1-3])$/.test(name),
				),
			'Invalid functional missing lanes',
		);
	}
	const created = timestamp(run.created_at);
	const offset = (time) => timestamp(time) - created;
	for (const ms of [firstExecutedMs, firstUnexpectedEndMs])
		if (ms != null)
			assert(reports && Number.isSafeInteger(ms) && ms >= 0, 'Invalid functional timestamp');
	if (firstExecutedMs != null && firstUnexpectedEndMs != null)
		assert(firstExecutedMs <= firstUnexpectedEndMs, 'Invalid functional execution order');
	const possible = work.filter(({ name, lane, functionalEnd }) => {
		if (excluded.has(name)) return false;
		if (firstExecutedMs != null) {
			if (lane?.firstRelevant && firstExecutedMs > offset(lane.firstRelevant)) return false;
			if (functionalEnd && firstExecutedMs > offset(functionalEnd)) return false;
		}
		return (
			firstUnexpectedEndMs == null ||
			!functionalEnd ||
			firstUnexpectedEndMs <= offset(functionalEnd)
		);
	});
	assert(possible.length >= reports, 'Inconsistent functional execution order');
	const inside = (step, ms) =>
		created + ms >= Date.parse(step.started_at) &&
		created + ms < Date.parse(step.completed_at) + 1000;
	if (firstExecutedMs != null)
		assert(
			possible.some(({ step }) => inside(step, firstExecutedMs)),
			'Invalid functional timestamp',
		);
	// When names are unavailable, the same subset must explain all facts.
	// With eight lanes there are at most 70 subsets of a given size.
	const fits = (rows) => {
		if (firstExecutedMs != null && !rows.some(({ step }) => inside(step, firstExecutedMs)))
			return false;
		if (
			firstUnexpectedEndMs != null &&
			!rows.some(
				({ step, lane, functionalEnd, passed }) =>
					inside(step, firstUnexpectedEndMs) &&
					(!passed || functional.recovered) &&
					(!lane || (functionalEnd && offset(functionalEnd) === firstUnexpectedEndMs)),
			)
		)
			return false;
		return countsAgree(rows, functional);
	};
	if (possible.length === reports) return fits(possible);
	for (let mask = 0; mask < 2 ** possible.length; mask++) {
		const rows = possible.filter((_, i) => mask & (1 << i));
		if (rows.length === reports && fits(rows)) return true;
	}
	return false;
}

function countsAgree(rows, { recovered, observedFlaky, observedUnexpected = 0, observedRetries }) {
	// Every recovered lane accounts for at least one distinct flaky test.
	// A missing receipt gives no upper bound, but a passed step rules out
	// a terminal unexpected outcome even if the workflow failed elsewhere.
	const sum = (value) => rows.reduce((n, w) => n + value(w), 0);
	const failures = ({ lane }) => lane?.failures ?? Number.POSITIVE_INFINITY;
	const requiredFlaky = sum((w) => Number(w.recovered));
	const maxFlaky = sum((w) => (w.lane?.recovered === false ? 0 : failures(w)));
	const maxUnexpected = sum((w) => (w.passed ? 0 : failures(w) - Number(w.recovered)));
	const flaky = observedFlaky ?? (recovered ? Math.max(1, requiredFlaky) : 0);
	const unexpected = observedUnexpected ?? 0;
	if (
		flaky < requiredFlaky ||
		flaky > maxFlaky ||
		unexpected > maxUnexpected ||
		flaky + unexpected > sum(failures)
	)
		return false;
	// Serial peers may retry without failing. There is no reverse bound.
	const requiredRetries = sum((w) => (w.passed ? (w.lane?.failures ?? 0) : Number(w.recovered)));
	return observedRetries == null || observedRetries >= Math.max(flaky, requiredRetries);
}

function validateFunctional(run, work, missing) {
	const { functional, retryOnly } = run.evidence;
	const { reports, recovered, observedFlaky, observedRetries, observedUnexpected } = functional;
	assert(
		Number.isInteger(reports) &&
			reports >= 0 &&
			reports <= work.length &&
			(recovered === true ? reports > 0 : recovered === (reports === 8 ? false : null)),
		'Invalid functional coverage',
	);
	if (reports < work.length) missing('partial functional coverage');
	for (const count of [observedFlaky, observedRetries, observedUnexpected]) {
		if (count != null)
			assert(
				Number.isSafeInteger(count) && count >= 0 && (reports || !count),
				'Invalid functional count',
			);
	}
	if (observedFlaky != null)
		assert(observedFlaky > 0 === (recovered === true), 'Inconsistent functional flaky count');
	if (recovered) assert(retryOnly !== false, 'Contradictory functional retry evidence');
	assert(
		reportCoverage(run, work, functional),
		'Inconsistent functional reports and browser evidence',
	);
}

function observation({ run, since, arm, graph, reason, auditOnly }, measure, environment, pending) {
	const missing = (what) => pending.push(`${key(run)}: ${what}`);
	const comparisonGaps = [];
	const comparisonMissing = (what) => (auditOnly ? comparisonGaps.push(what) : missing(what));
	for (const [field, expected] of Object.entries(versions[graph])) {
		if (run[field] == null && expected !== null) missing(field);
	}
	if (run.tested_sha == null) missing('tested SHA');
	else assert(sha(run.tested_sha), `Invalid tested SHA ${key(run)}`);
	if (run.run_started_at == null) missing('attempt start');
	if (run.environment == null) comparisonMissing('runner environment');
	else assert(run.environment === environment, `Incompatible runner environment ${key(run)}`);
	if (run.conclusion === null) missing('unfinished attempt');
	const data = measure(run, graph);
	const { code, visual, evidence } = run;
	if (!flag(code) || !flag(visual)) missing('scope');
	if (flag(code)) {
		if (data.green || data.docs) assert(code === data.green, `Incorrect code scope ${key(run)}`);
		if (!code)
			assert(
				visual !== true &&
					run.jobs.every(
						(j) =>
							j.conclusion === 'skipped' ||
							j.name === 'Change detection' ||
							j.name === 'Test (unit + E2E guardrails)',
					),
				`Non-docs work ${key(run)}`,
			);
	}
	if (flag(visual)) {
		if (run.conclusion === 'success' && !data.docs)
			assert(
				data.visualResult === (visual ? 'success' : 'skipped'),
				`Incorrect visual scope ${key(run)}`,
			);
		if (!visual)
			assert(
				data.visualResult == null || data.visualResult === 'skipped',
				`Unexpected visual work ${key(run)}`,
			);
	}
	if (run.conclusion === 'success' && data.summary !== 'success')
		throw new Error(`Missing successful summary ${key(run)}`);
	if (['unfinished', 'missing'].includes(data.summary) || data.summary == null)
		missing('summary unavailable');
	const active = run.jobs.filter(
		(j) => j.conclusion !== 'skipped' && Date.parse(j.started_at) >= since,
	);
	const ends = active.map((j) => Date.parse(j.completed_at));
	const end = ends.length && ends.every(Number.isFinite) ? Math.max(...ends) : null;
	if (!end || data.runnerSeconds === null) missing('execution spans');
	if (evidence != null)
		assert(
			evidence.id === run.id &&
				evidence.run_attempt === run.run_attempt &&
				evidence.tested_sha === run.tested_sha,
			`Mixed evidence ${key(run)}`,
		);
	const complete = hash(evidence?.logs) && hash(evidence?.json);
	if (code !== false && (!complete || !flag(evidence.retryOnly) || !flag(evidence.infrastructure)))
		comparisonMissing('reliability sources');
	const executed = browserWork(active, graph, evidence);
	const signals = graph === 'candidate' ? signal(run, executed, evidence, missing) : null;
	if (signals?.unknownPrediction) missing('unknown priority prediction');
	const functional = evidence?.functional;
	if (functional) {
		assert(complete, 'Missing functional sources');
		validateFunctional(run, executed, missing);
	}
	return {
		id: run.id,
		run_attempt: run.run_attempt,
		head: run.head_sha,
		tested: run.tested_sha,
		conclusion: run.conclusion,
		created_at: run.created_at,
		since,
		end,
		arm,
		...(reason && { reason, workflowSha256: run.workflowSha256 ?? null }),
		...(auditOnly && { auditOnly, comparisonGaps }),
		code: flag(code) ? code : null,
		visual: flag(visual) ? visual : null,
		retryOnly: complete && flag(evidence.retryOnly) ? evidence.retryOnly : null,
		infrastructure: complete && flag(evidence.infrastructure) ? evidence.infrastructure : null,
		functional,
		signals,
		...data,
	};
}

function validate(snapshot, measure) {
	const { manifest, source } = snapshot;
	assert(
		manifest?.version === 1 &&
			manifest.inventoryDigest === inventoryDigest &&
			manifest.sha256 === digest(source),
		'Invalid candidate seal',
	);
	const { records, unverifiedRollout } = enumerate(source);
	const pending = [];
	if (!source.allEvents) pending.push('Missing workflow number audit');
	if (unverifiedRollout) pending.push('Unverified workflow transition');
	const environment = records.find(
		(r) => !r.context && r.arm !== 'intervening' && hash(r.run.environment),
	)?.run.environment;
	const rows = [];
	const intervals = [];
	const latest = new Map();
	let lastId = null;
	let greens = 0;
	for (const record of records) {
		const { run, since } = record;
		if ((lastId !== null && run.id !== lastId) || record.context) {
			const ends = run.jobs
				.filter((j) => j.conclusion !== 'skipped' && Date.parse(j.started_at) >= since)
				.map((j) => Date.parse(j.completed_at));
			const end = ends.length ? Math.max(...ends) : null;
			if (!end || run.conclusion === null) pending.push(`Unknown overlap ${key(run)}`);
			intervals.push({ id: run.id, run_attempt: run.run_attempt, since, end });
			continue;
		}
		const row = observation(record, measure, environment, pending);
		latest.set(row.id, row.conclusion);
		rows.push(row);
		intervals.push(row);
		if (row.arm === 'candidate' && row.green) {
			greens++;
			if (greens === 31) lastId = run.id;
		}
	}
	for (const row of rows) {
		row.overlap = row.end
			? intervals
					.filter((other) => other !== row && other.end > row.since && other.since < row.end)
					.map(key)
			: null;
	}
	const through = source.coverage?.through;
	if (
		source.coverage?.complete !== true ||
		!through ||
		source.listing.some((l) => timestamp(l.updated_at) > timestamp(through))
	)
		pending.push('Incomplete overlap coverage');
	return { rows, pending, latest };
}

function distribution(values) {
	const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
	const count = sorted.length;
	const mid = Math.floor(count / 2);
	return {
		count,
		unknown: values.length - count,
		median: count ? (sorted[mid] + sorted[count - 1 - mid]) / 2 : null,
		p90: sorted[Math.ceil(count * 0.9) - 1] ?? null,
	};
}

function failed(conclusion) {
	return conclusion !== null && conclusion !== 'success' && conclusion !== 'cancelled';
}

function reliability(rows) {
	const code = rows.filter((r) => r.code === true);
	function rate(values) {
		const affected = values.filter((x) => x === true).length;
		const known = values.filter(flag).length;
		return {
			affected,
			known,
			unknown: values.length - known,
			rate: known === values.length && known ? affected / known : null,
		};
	}
	const terminal = (test) =>
		rate(code.map((r) => (r.conclusion == null ? null : test(r.conclusion))));
	return {
		total: rows.length,
		eligible: code.length,
		unknownScope: rows.filter((r) => r.code === null).length,
		failure: terminal(failed),
		cancelled: terminal((c) => c === 'cancelled'),
		retryOnly: rate(code.map((r) => r.retryOnly)),
		functionalRecovery: rate(code.map((r) => r.functional?.recovered)),
		functionalReports: code.reduce((n, r) => n + (r.functional?.reports ?? 0), 0),
		infrastructure: rate(code.map((r) => r.infrastructure)),
	};
}

function timings(rows) {
	return {
		seconds: distribution(rows.map((r) => r.seconds)),
		runnerMinutes: distribution(rows.map((r) => r.runnerSeconds / 60)),
		maxGap: distribution(rows.map((r) => r.maxGap)),
		pooledGap: distribution(rows.flatMap((r) => r.gaps)),
	};
}

function audit(rows, latest) {
	const first = rows.filter((r) => r.run_attempt === 1);
	const outcomes = (get) => {
		const counts = {};
		for (const row of first) {
			const outcome = get(row) ?? 'unfinished';
			counts[outcome] = (counts[outcome] ?? 0) + 1;
		}
		return counts;
	};
	return {
		firstOutcomes: outcomes((r) => r.conclusion),
		latest: outcomes((r) => latest.get(r.id)),
		missingSummary: rows.filter((r) => r.summary === 'missing').map(key),
		unfinishedSummary: rows.filter((r) => r.summary === 'unfinished').map(key),
		attempts: rows,
	};
}

function cohort(rows, latest) {
	const first = rows.filter((r) => r.run_attempt === 1);
	const green = first.filter((r) => r.green);
	const strata = {};
	for (const row of green) {
		const scope = `visual:${row.visual ?? 'unknown'}`;
		const load = row.overlap?.length ? 'overlap' : 'noObservedOverlap';
		for (const label of [scope, load, `${scope}/${load}`]) {
			strata[label] ??= [];
			strata[label].push(row);
		}
	}
	const heads = (sample) => new Set(sample.map((r) => r.head)).size;
	const total = (field) => {
		const values = first.map((r) => r.signals?.[field]).filter(Number.isFinite);
		return values.length ? values.reduce((a, b) => a + b, 0) : null;
	};
	return {
		count: green.length,
		heads: heads(green),
		firstHeads: heads(first),
		...audit(rows, latest),
		...timings(green),
		strata: Object.fromEntries(Object.entries(strata).map(([k, v]) => [k, timings(v)])),
		first: reliability(first),
		green: reliability(green),
		reruns: reliability(rows.filter((r) => r.run_attempt > 1)),
		all: reliability(rows),
		firstRelevant: distribution(first.map((r) => r.signals?.firstRelevant)),
		firstFailure: distribution(
			first.map((r) => {
				const end = r.functional?.firstUnexpectedEndMs;
				const shadow = r.signals?.firstFailure;
				if (end == null) return shadow;
				return shadow == null ? end / 1000 : Math.min(shadow, end / 1000);
			}),
		),
		failedStep: distribution(first.map((r) => r.failedStep?.seconds)),
		priority: { hits: total('hits'), misses: total('misses'), unscored: total('unscored') },
	};
}

export function candidateReport(snapshot, measure) {
	const { rows, pending, latest } = validate(snapshot, measure);
	const { origin, mixed, review } = snapshot.source;
	const candidate = cohort(
		rows.filter((r) => r.arm === 'candidate'),
		latest,
	);
	const control = cohort(
		rows.filter((r) => r.arm === 'control'),
		latest,
	);
	const intervening = audit(
		rows.filter((r) => r.arm === 'intervening'),
		latest,
	);
	if (intervening.attempts.some((r) => r.reason === 'older-workflow' && !r.auditOnly))
		pending.push('Intervening older workflow');
	const misses = [];
	// A later cancellation must not hide an intervening successful rescue.
	const failedFirsts = new Set();
	for (const attempt of rows) {
		if (attempt.arm === 'control' || attempt.reason === 'older-workflow') continue;
		if (attempt.run_attempt === 1 && failed(attempt.conclusion)) failedFirsts.add(attempt.id);
		if (
			attempt.run_attempt > 1 &&
			attempt.conclusion === 'success' &&
			failedFirsts.delete(attempt.id)
		)
			misses.push(`Workflow rescue ${attempt.id}/1 -> ${key(attempt)}`);
	}
	const increases = [];
	let gaps = null;
	if (control.count !== 31 || candidate.count !== 31) pending.push('Need 31 green firsts per arm');
	else {
		if (candidate.seconds.median > 720) misses.push('median > 720s');
		if (candidate.seconds.p90 > 840) misses.push('p90 > 840s');
		const medianMs = (arm) => Math.round(arm.runnerMinutes.median * 60000);
		if (medianMs(candidate) * 10 > medianMs(control) * 11) misses.push('runner cost > 110%');
		gaps = {
			perRun: candidate.maxGap.p90 <= control.maxGap.p90 + 10,
			pooled: candidate.pooledGap.p90 <= control.pooledGap.p90 + 10,
		};
		if (gaps.perRun !== gaps.pooled) pending.push('Queue sensitivity disagreement');
		else if (!gaps.perRun) misses.push('queue p90 > control + 10s');
	}
	for (const group of ['first', 'all']) {
		for (const field of ['retryOnly', 'infrastructure']) {
			const before = control[group][field].rate;
			const after = candidate[group][field].rate;
			if (before === null || after === null) pending.push(`${group}.${field} unknown`);
			else if (after > before) increases.push(`${group}.${field}`);
		}
	}
	if (
		!hash(review?.sha256) ||
		!flag(review.newFlake) ||
		!flag(review.lostSignal) ||
		(increases.length && review.investigated !== true)
	)
		pending.push('Reliability review');
	if (review?.newFlake || review?.lostSignal) misses.push('New flake or lost signal');
	const pair = [mixed?.native, mixed?.ordered];
	if (
		!pair.every(
			(trial) =>
				sha(trial?.appTree) &&
				hash(trial.membership) &&
				hash(trial.sha256) &&
				hash(trial.affected) &&
				positive(trial.firstRelevantMs),
		)
	)
		pending.push('Missing paired mixed trial');
	else {
		const [native, ordered] = pair;
		assert(
			(native.id == null || ordered.id == null || String(native.id) !== String(ordered.id)) &&
				native.appTree === ordered.appTree &&
				native.membership === ordered.membership &&
				native.affected === ordered.affected &&
				native.sha256 !== ordered.sha256,
			'Unmatched mixed trial',
		);
		if (ordered.firstRelevantMs >= native.firstRelevantMs) misses.push('No earlier affected start');
	}
	const decision = misses.length
		? 'missed-target'
		: pending.length
			? 'pending'
			: origin === 'fixture'
				? 'fixture-pass'
				: 'qualified';
	return {
		mode: 'candidate',
		origin,
		decision,
		qualified: decision === 'qualified',
		pending,
		misses,
		increases,
		gaps,
		mixed,
		historical: { count: 31, median: 846, p90: 1081 },
		control,
		candidate,
		intervening,
	};
}
