import { readFileSync } from 'node:fs';
import { candidateReport } from './pr-timing-candidate.mjs';
import { combined, inventories, packaging } from './pr-timing-inventory.mjs';
import { measurements, verifySnapshot } from './pr-timing-snapshot.mjs';
import workflow from './pr-timing-workflow.json' with { type: 'json' };

const changes = 'Change detection';
const setup = 'E2E setup (package deps, browser cache, frontend build)';
const visual = 'Visual subset (pinned container)';
const merge = 'Merge E2E blob reports';
const feMerge = 'Merge FE unit blob reports';
const summary = 'Test (unit + E2E guardrails)';
const frontend = Array.from({ length: 4 }, (_, i) => `FE unit shard ${i + 1}/4`);
const lanes = [
	...Array.from({ length: 5 }, (_, i) => `E2E (desktop shard ${i + 1}/5)`),
	...Array.from({ length: 3 }, (_, i) => `E2E (mobile shard ${i + 1}/3)`),
];
const required = [...measurements.keys()];
// GitHub leaves matrix expressions unexpanded when it skips the entire job.
// These aliases never participate in code-run measurement or attribution.
const skippedGroups = new Map([
	[`FE unit shard ${'$'}{{ matrix.shard }}/4`, 'test-fe'],
	[
		`E2E (${'$'}{{ matrix.project }} shard ${'$'}{{ matrix.shard }}/${'$'}{{ matrix.total }})`,
		'test-e2e',
	],
	[`Build ${'$'}{{ matrix.arch }}`, 'build'],
]);
for (const { key, jobs } of workflow.groups) {
	for (const name of jobs) {
		if (name !== changes && name !== summary) skippedGroups.set(name, key);
	}
}
const groupCount = new Set(skippedGroups.values()).size;
const conclusions = new Set([
	'success',
	'failure',
	'cancelled',
	'timed_out',
	'action_required',
	'neutral',
	'skipped',
	'stale',
	'startup_failure',
]);

function predecessors(name, active) {
	if (name === changes) return [];
	if (name === summary) return active.filter((other) => other !== summary);
	if (name === merge) return lanes;
	if (name === feMerge) return frontend;
	if (name === visual || lanes.includes(name)) return [setup];
	return [changes];
}

function elapsed(start, end) {
	const seconds = (Date.parse(end) - Date.parse(start)) / 1000;
	return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function measure(run, strictGraph, inventory = measurements, checkPassedJobs = false) {
	const jobs = Object.create(null);
	let firstFailure = null;
	let runnerSeconds = 0;
	for (const job of run.jobs) {
		if (job.conclusion === 'skipped') continue;
		const strict = strictGraph || (checkPassedJobs && job.conclusion === 'success');
		const { id, name, started_at, completed_at } = job;
		const start = elapsed(run.created_at, started_at);
		const finish = elapsed(run.created_at, completed_at);
		const execution = elapsed(started_at, completed_at);
		if (strict && execution === null) {
			throw new Error(`Run ${run.id}: inverted or invalid duration for ${name}`);
		}
		if (strict && (start === null || !Array.isArray(job.steps) || !job.steps.length)) {
			throw new Error(`Run ${run.id}: invalid timing or missing steps for ${name}`);
		}
		// GitHub can report a cancelled job ending before it started.
		runnerSeconds = execution === null || runnerSeconds === null ? null : runnerSeconds + execution;
		const steps = Object.create(null);
		const info = { id, start, finish, execution, steps };
		jobs[name] = info;
		for (const step of job.steps) {
			if (step.conclusion === 'skipped') continue;
			const duration = elapsed(step.started_at, step.completed_at);
			if (
				strict &&
				(duration === null ||
					step.conclusion !== 'success' ||
					elapsed(started_at, step.started_at) === null ||
					elapsed(step.completed_at, completed_at) === null)
			) {
				throw new Error(`Run ${run.id}: invalid step ${name}: ${step.name}`);
			}
			if (strict && (!step.name || Object.hasOwn(steps, step.name))) {
				throw new Error(`Run ${run.id}: invalid or duplicate step for ${name}`);
			}
			steps[step.name] = duration;
			if (step.name.startsWith('Functional E2E')) info.functional = duration;
			if (step.name.startsWith('Accessibility gate')) info.accessibility = duration;
			if (step.name === 'Install Playwright system dependencies')
				info.browserPreparation = duration;
			if (step.name.startsWith('Functional E2E') || step.name.startsWith('Accessibility gate')) {
				info.beforeTests ??= elapsed(started_at, step.started_at);
			}
			const seconds = elapsed(run.created_at, step.completed_at);
			if (
				step.conclusion === 'failure' &&
				seconds !== null &&
				(!firstFailure || seconds < firstFailure.seconds)
			) {
				firstFailure = { job: name, step: step.name, seconds };
			}
		}
		if (strict) {
			for (const step of inventory.get(name)) {
				if (!Object.hasOwn(steps, step)) {
					const kind = step === combined ? ' (functional step)' : '';
					throw new Error(`Run ${run.id}: missing step ${step}${kind} in ${name}`);
				}
			}
		}
		if (
			strict &&
			lanes.includes(name) &&
			(info.browserPreparation == null ||
				(inventory === measurements
					? info.functional == null || (name === lanes[0]) !== (info.accessibility != null)
					: steps[combined] == null || info.functional != null || info.accessibility != null))
		) {
			throw new Error(`Run ${run.id}: incomplete browser steps for ${name}`);
		}
	}
	const active = Object.keys(jobs);
	for (const name of active) {
		const ends = predecessors(name, active).map((key) => jobs[key]?.finish);
		const job = jobs[name];
		job.gap =
			job.start === null || ends.some((end) => end == null)
				? null
				: job.start - Math.max(0, ...ends);
		if (strictGraph && (job.gap === null || job.gap < 0))
			throw new Error(`Run ${run.id}: invalid predecessor for ${name}`);
	}
	return { jobs, firstFailure, runnerSeconds };
}

function validateIdentities(run, byName) {
	if (run.jobs.some((job) => !Number.isSafeInteger(job.id) || job.id < 1)) {
		throw new Error(`Run ${run.id}: invalid job ID`);
	}
	if (
		byName.size !== run.jobs.length ||
		new Set(run.jobs.map((j) => j.id)).size !== run.jobs.length
	) {
		throw new Error(`Run ${run.id}: duplicate job`);
	}
}

function validateGreen(run, byName, names = required) {
	for (const name of names) {
		const outcome = byName.get(name)?.conclusion;
		if (outcome !== 'success' && !(name === visual && outcome === 'skipped')) {
			throw new Error(`Run ${run.id}: missing or unsuccessful ${name}`);
		}
	}
	if (byName.size !== names.length) throw new Error(`Run ${run.id}: unexpected topology`);
}

function aggregate(rows) {
	const ordered = rows.filter((row) => row.last).sort((a, b) => a.seconds - b.seconds);
	const count = ordered.length;
	const last = {};
	for (const row of ordered) last[row.last] = (last[row.last] ?? 0) + 1;
	const mid = Math.floor(count / 2);
	const worst = ordered.at(-1);
	return {
		count,
		median: count ? (ordered[mid].seconds + ordered[count - 1 - mid].seconds) / 2 : null,
		p90: ordered[Math.ceil(count * 0.9) - 1]?.seconds ?? null,
		last,
		worst: worst ? { id: worst.id, seconds: worst.seconds } : null,
	};
}

export function report(snapshot) {
	if (snapshot?.mode === 'candidate') return candidateReport(snapshot, measureAttempt);
	verifySnapshot(snapshot);
	return summarizeAttempts(snapshot);
}

function measureAttempt(run, graph) {
	const inventory = inventories[graph];
	const byName = new Map(run.jobs.map((job) => [job.name, job]));
	validateIdentities(run, byName);
	const groups = new Map(skippedGroups);
	if (graph === 'candidate') groups.set(packaging, 'package-contracts');
	const skipped = new Set();
	for (const job of run.jobs) {
		if (!inventory.has(job.name) && !(job.conclusion === 'skipped' && groups.has(job.name)))
			throw new Error(`Run ${run.id}: unexpected topology ${job.name}`);
		if (job.conclusion === 'skipped') {
			if (job.steps.some((s) => s.conclusion !== 'skipped'))
				throw new Error(`Run ${run.id}: work in skipped job ${job.name}`);
			skipped.add(groups.get(job.name));
		}
	}
	const gate = byName.get(summary);
	const success = run.conclusion === 'success';
	const first = run.run_attempt === 1;
	const docs =
		success &&
		!skipped.has(undefined) &&
		skipped.size === new Set(groups.values()).size &&
		run.jobs.every(
			(job) =>
				job.name === changes ||
				job.name === summary ||
				(job.conclusion === 'skipped' && groups.has(job.name)),
		);
	if (success) {
		if (docs) {
			if (byName.get(changes)?.conclusion !== 'success' || gate?.conclusion !== 'success')
				throw new Error(`Run ${run.id}: incomplete docs gate`);
		} else validateGreen(run, byName, [...inventory.keys()]);
	}
	// A failed workflow may still have completed jobs. Check the steps we
	// have against their graph even when the job itself was cancelled.
	for (const job of run.jobs) {
		if (job.conclusion === 'skipped') continue;
		const expected = (docs || run.code === false ? measurements : inventory).get(job.name);
		for (const step of job.steps) {
			if (step.conclusion === 'skipped' || expected?.includes(step.name)) continue;
			if (
				graph === 'candidate' &&
				job.name === merge &&
				job.conclusion === 'failure' &&
				step.name === 'Upload rejected E2E archive diagnostics'
			)
				continue;
			if (
				/^(Set up job|Complete job|Initialize containers|Stop containers|Post .+)$/.test(step.name)
			)
				continue;
			throw new Error(`Run ${run.id}: unexpected step ${step.name}`);
		}
	}
	const active = first
		? run.jobs
		: run.jobs.filter((job) => !(Date.parse(job.started_at) < Date.parse(run.run_started_at)));
	// The complete graph includes carried prerequisites. Validate it before
	// reducing to the work (and cost) of this attempt alone.
	// Impact steps are conditional on code. A cancellation may leave scope
	// unknown with only change detection and the summary executed.
	const partialDocs =
		!success &&
		run.code !== true &&
		run.jobs.every(
			(job) => job.conclusion === 'skipped' || job.name === changes || job.name === summary,
		);
	const measured = measure(run, success, docs || partialDocs ? measurements : inventory, true);
	const data = first ? measured : measure({ ...run, jobs: active }, false);
	if (success && !active.includes(gate)) throw new Error(`Run ${run.id}: missing fresh summary`);
	const green = success && first && !docs;
	const names = Object.keys(data.jobs);
	const gaps = lanes.map((name) => data.jobs[name]?.gap ?? null);
	return {
		green,
		docs,
		summary: !gate ? 'missing' : !gate.completed_at ? 'unfinished' : gate.conclusion,
		summaryJob: gate?.id ?? null,
		summarySeconds: data.jobs[summary]?.finish ?? null,
		visualResult: byName.get(visual)?.conclusion ?? null,
		seconds: green ? data.jobs[summary].finish : null,
		last: green
			? predecessors(summary, names).sort((a, b) => data.jobs[b].finish - data.jobs[a].finish)[0]
			: null,
		gaps,
		maxGap: gaps.every(Number.isFinite) ? Math.max(...gaps) : null,
		runnerSeconds: names.length ? data.runnerSeconds : null,
		failedStep: data.firstFailure,
	};
}

export function summarizeAttempts({ runs }) {
	if (!Array.isArray(runs) || !runs.length) throw new Error('Expected a nonempty runs array');
	const excluded = {
		failed: [],
		cancelled: [],
		docs: [],
		reruns: [],
		missingSummary: [],
		unfinishedSummary: [],
	};
	const attempts = [];
	const latestById = new Map();
	const seen = new Set();
	const reruns = new Set();
	for (const run of runs) {
		const { id, run_attempt, conclusion } = run;
		if (conclusion === undefined || conclusion === '')
			throw new Error(`Run ${id}: missing conclusion`);
		if (conclusion !== null && !conclusions.has(conclusion))
			throw new Error(`Run ${id}: unknown conclusion`);
		if (
			run.latest &&
			(!conclusions.has(run.latest.conclusion) ||
				!Number.isSafeInteger(run.latest.run_attempt) ||
				run.latest.run_attempt < 1)
		)
			throw new Error(`Run ${id}: invalid latest attempt`);
		const key = `${id}/${run_attempt}`;
		if (
			run.event !== 'pull_request' ||
			!Number.isSafeInteger(id) ||
			!/^[0-9a-f]{40}$/.test(run.head_sha) ||
			!Number.isInteger(run_attempt) ||
			run_attempt < 1 ||
			!Array.isArray(run.jobs) ||
			!Number.isFinite(Date.parse(run.created_at)) ||
			seen.has(key)
		) {
			throw new Error(`Invalid or duplicate run ${key}`);
		}
		seen.add(key);
		const latest = run.latest?.run_attempt > run_attempt ? run.latest : run;
		if (latest.run_attempt > (latestById.get(id)?.run_attempt ?? 0)) latestById.set(id, latest);
		if (latest.run_attempt > 1) reruns.add(id);
		if (run_attempt !== 1) continue;
		const byName = new Map(run.jobs.map((job) => [job.name, job]));
		if (conclusion === 'success') validateIdentities(run, byName);
		const gate = byName.get(summary);
		if (conclusion === null && gate?.completed_at) throw new Error(`Run ${id}: missing conclusion`);
		if (!gate) excluded.missingSummary.push(id);
		else if (!gate.completed_at || !gate.conclusion) excluded.unfinishedSummary.push(id);
		const gated = run.jobs.filter((job) => job.name !== changes && job.name !== summary);
		const docs =
			byName.get(changes)?.conclusion === 'success' &&
			gate?.conclusion === 'success' &&
			gate.completed_at != null &&
			gated.every((job) => job.conclusion === 'skipped' && skippedGroups.has(job.name)) &&
			new Set(gated.map((job) => skippedGroups.get(job.name))).size === groupCount;
		if (docs) excluded.docs.push(id);
		if (conclusion === 'cancelled') excluded.cancelled.push(id);
		else if (conclusion && conclusion !== 'success') excluded.failed.push(id);
		const green = conclusion === 'success' && !docs;
		if (green) validateGreen(run, byName);
		const row = { id, conclusion, ...measure(run, green) };
		if (green) {
			row.seconds = row.jobs[summary].finish;
			row.last = predecessors(summary, Object.keys(row.jobs)).sort(
				(a, b) => row.jobs[b].finish - row.jobs[a].finish,
			)[0];
		}
		attempts.push(row);
	}
	for (const id of reruns) {
		if (!seen.has(`${id}/1`)) throw new Error(`Missing first attempt for run ${id}`);
	}
	excluded.reruns = [...reruns];
	const latest = {};
	for (const run of latestById.values()) {
		const outcome = run.conclusion ?? 'unfinished';
		latest[outcome] = (latest[outcome] ?? 0) + 1;
	}
	return { green: aggregate(attempts), excluded, latest, attempts };
}

// In execution order, not grouped or sorted after the fact.
const order = 'ubuntu microsoft chialab microsoft chialab ubuntu chialab ubuntu microsoft'.split(
	' ',
);

function validTrialRecord(row) {
	return (
		typeof row.id === 'string' &&
		row.id.trim() !== '' &&
		row.run_attempt === 1 &&
		[row.membership, row.skips, row.eligibility].every(
			(digest) => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest),
		)
	);
}

function trialArm(rows, expected, controlTotal) {
	const reasons = [];
	for (const row of rows) {
		for (const [key, value] of Object.entries(expected)) {
			if (row[key] === value) continue;
			if (row.arm === 'ubuntu') throw new Error(`Invalid Ubuntu control ${row.id}: ${key}`);
			reasons.push(`run ${row.id}: ${key}`);
		}
	}
	// Exactly three runs. slowestMs starts at runner job start, before container init.
	const median = (key) => rows.map((row) => row[key]).sort((a, b) => a - b)[1];
	const medianMs = median('slowestMs');
	const medianTotalMs = median('totalMs');
	const worstMs = Math.max(...rows.map((row) => row.worstMs));
	if (medianTotalMs > controlTotal + 20000) reasons.push('total exceeds Ubuntu + 20s');
	if (worstMs > 90000) reasons.push('preparation exceeds 90s');
	return { medianMs, medianTotalMs, worstMs, qualified: reasons.length === 0, reasons };
}

const nativeFields = [
	'id',
	'run_attempt',
	'conclusion',
	'appTree',
	'lock',
	'membership',
	'skips',
	'eligibility',
	'diagnostics',
];
const runFields = [
	...nativeFields,
	'arm',
	'addedRetries',
	'addedFailures',
	'addedFlakes',
	'slowestMs',
	'worstMs',
	'totalMs',
];

function checkTrialFields(record, fields, path) {
	for (const key of Object.keys(record)) {
		if (!fields.includes(key)) throw new Error(`Unknown trial field ${path}.${key}`);
	}
}

export function trials(input) {
	checkTrialFields(input, ['mode', 'native', 'rotation'], '$');
	const { mode, native, rotation } = input;
	if (mode !== 'trials') throw new Error('Expected trials mode');
	if (!Array.isArray(rotation) || rotation.length !== order.length)
		throw new Error('Invalid trial rotation');
	checkTrialFields(native, nativeFields, '$.native');
	const { appTree, lock, membership, skips, eligibility } = native;
	if (
		!validTrialRecord(native) ||
		native.conclusion !== 'success' ||
		native.diagnostics !== true ||
		typeof appTree !== 'string' ||
		!/^[a-f0-9]{40}$/.test(appTree) ||
		typeof lock !== 'string' ||
		!/^[a-f0-9]{64}$/.test(lock)
	)
		throw new Error('Invalid native reference');
	const ids = new Set([native.id]);
	for (const [index, row] of rotation.entries()) {
		checkTrialFields(row, runFields, `$.rotation[${index}]`);
		if (row.arm !== order[index]) throw new Error('Invalid trial rotation');
		const { id, slowestMs, worstMs, totalMs, addedRetries, addedFailures, addedFlakes } = row;
		if (
			!validTrialRecord(row) ||
			ids.has(id) ||
			row.appTree !== appTree ||
			row.lock !== lock ||
			typeof row.diagnostics !== 'boolean' ||
			!conclusions.has(row.conclusion) ||
			![addedRetries, addedFailures, addedFlakes].every(
				(count) => Number.isSafeInteger(count) && count >= 0,
			) ||
			![slowestMs, worstMs, totalMs].every(Number.isSafeInteger) ||
			slowestMs < 0 ||
			slowestMs > worstMs ||
			worstMs > totalMs
		)
			throw new Error(`Invalid trial run ${id}`);
		ids.add(id);
	}
	const expected = {
		membership,
		skips,
		eligibility,
		diagnostics: true,
		conclusion: 'success',
		addedRetries: 0,
		addedFailures: 0,
		addedFlakes: 0,
	};
	const rows = (arm) => rotation.filter((row) => row.arm === arm);
	const ubuntu = trialArm(rows('ubuntu'), expected, Number.POSITIVE_INFINITY);
	const microsoft = trialArm(rows('microsoft'), expected, ubuntu.medianTotalMs);
	const chialab = trialArm(rows('chialab'), expected, ubuntu.medianTotalMs);
	const arms = { ubuntu, microsoft, chialab };
	let winner = microsoft.qualified ? 'microsoft' : 'ubuntu';
	if (chialab.qualified) {
		if (arms[winner].medianMs - chialab.medianMs < 10000)
			chialab.reasons.push(`insufficient saving against ${winner}`);
		else if (microsoft.qualified && chialab.medianTotalMs > microsoft.medianTotalMs)
			chialab.reasons.push('slower total than microsoft');
		else winner = 'chialab';
	}
	return { mode, winner, arms };
}

if (import.meta.main) {
	try {
		const explicit = process.argv.length === 4 && process.argv[2] === 'trials';
		if (!explicit && process.argv.length !== 3)
			throw new Error('Usage: bun scripts/ci/pr-timing.mjs <input.json>');
		const input = JSON.parse(readFileSync(process.argv.at(-1), 'utf8'));
		const trial = explicit || input?.mode === 'trials';
		const result = trial ? trials(input) : report(input);
		process.stdout.write(`${JSON.stringify(result)}\n`);
		if (result.mode === 'candidate') {
			if (result.decision === 'pending') process.exitCode = 2;
			if (result.decision === 'missed-target') process.exitCode = 3;
		} else if (
			!trial &&
			!result.green.count &&
			result.excluded.docs.length !== result.attempts.length
		)
			process.exitCode = 1;
	} catch (error) {
		console.error(`Invalid timing input: ${error.message}`);
		process.exitCode = 1;
	}
}
