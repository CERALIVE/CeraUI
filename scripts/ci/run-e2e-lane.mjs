import { dlopen } from 'bun:ffi';
import assert from 'node:assert/strict';
import {
	constants,
	copyFileSync,
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { sleep, spawn } from 'bun';
import { plan, readCosts, shadow } from './e2e-plan.mjs';
import { blobDigest, census, runIdentity, writeReceipt } from './e2e-receipts.mjs';

const frontend = resolve('apps/frontend');
const root = `${frontend}/test-results`;
const reference = `${root}/EXPECTED.json`;
const reporter = resolve('scripts/ci/e2e-reporter.mjs');
const receipts = resolve('scripts/ci/e2e-receipts.mjs');
const widths = new Map([
	['desktop', 5],
	['mobile', 3],
]);
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const ids = (rows) => rows.map((t) => t.id);
const artifact = ({ id, total }) => `e2e-lane-${id}-of-${total}`;
const functional = ['--grep-invert', '@visual|@a11y|@gallery|@premigration-upgrade'];
const command = [process.execPath, 'run', '--filter', 'frontend', 'test:e2e', '--'];
const args = ({ project, shard, total }) => [
	...functional,
	`--project=${project}`,
	`--shard=${shard}/${total}`,
];

function matrix() {
	const { PROJECT: project, SHARD, TOTAL_SHARDS } = process.env;
	const total = widths.get(project);
	assert(
		total && TOTAL_SHARDS === String(total) && /^[1-5]$/u.test(SHARD) && Number(SHARD) <= total,
		'invalid matrix',
	);
	return { project, shard: Number(SHARD), total, id: `${project}-${SHARD}` };
}

// Linux reparents orphaned browsers to this CLI, even after setsid or an
// environment reset. Workflow servers are siblings, never our children.
const {
	symbols: { prctl, waitpid },
} = dlopen('libc.so.6', {
	prctl: { args: ['i32', 'u64', 'u64', 'u64', 'u64'], returns: 'i32' },
	waitpid: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
});
const PR_SET_CHILD_SUBREAPER = 36;
const WNOHANG = 1;

function signal(pid, kind) {
	try {
		process.kill(pid, kind);
	} catch (error) {
		if (error.code !== 'ESRCH') throw error;
	}
}

// Invocations are serial. Bun reaps the launcher first; waitpid then owns
// only adopted descendants. Each exit can expose another generation.
async function drain() {
	const start = performance.now();
	const deadlines = new Map();
	for (;;) {
		const result = waitpid(-1, null, WNOHANG);
		if (result > 0) {
			deadlines.delete(result);
			continue;
		}
		const children = [];
		for (const tid of readdirSync('/proc/self/task')) {
			try {
				const ids = readFileSync(`/proc/self/task/${tid}/children`, 'utf8').trim();
				if (ids) children.push(...ids.split(/\s+/u).map(Number));
			} catch (error) {
				if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
			}
		}
		if (result < 0 && !children.length) return;
		const elapsed = performance.now() - start;
		assert(elapsed < 5000, `lane descendants did not exit: ${children.join(',')}`);
		for (const pid of children) {
			const deadline = deadlines.get(pid);
			if (deadline === undefined) {
				signal(pid, 'SIGTERM');
				deadlines.set(pid, Math.min(elapsed + 300, 4500));
			} else if (elapsed >= deadline) signal(pid, 'SIGKILL');
		}
		await sleep(10);
	}
}

async function child(argv, env, { timeout = 120000, cwd = process.cwd(), capture = false } = {}) {
	const temp = mkdtempSync(resolve(tmpdir(), 'lane-'));
	let proc;
	let stopped = false;
	let force;
	function stop() {
		if (stopped) return;
		stopped = true;
		if (proc?.exitCode === null) {
			signal(-proc.pid, 'SIGTERM');
			force = setTimeout(() => signal(-proc.pid, 'SIGKILL'), 300);
		}
	}
	const timer = setTimeout(stop, timeout);
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
	try {
		proc = spawn(argv, {
			cwd,
			env: { ...process.env, CERAUI_PARTITION: '', ...env, TMPDIR: temp },
			stdin: 'ignore',
			stdout: capture ? 'pipe' : 'inherit',
			stderr: 'inherit',
			detached: true,
		});
		const output = capture ? proc.stdout.text() : null;
		const exit = await proc.exited.finally(async () => {
			clearTimeout(force);
			await drain();
		});
		const stdout = await output;
		assert(!stopped, 'Playwright timeout or cancellation');
		return { exit, stdout };
	} finally {
		clearTimeout(force);
		clearTimeout(timer);
		process.off('SIGTERM', stop);
		process.off('SIGINT', stop);
		rmSync(temp, { recursive: true, force: true });
	}
}

function schedule(listed) {
	const { GITHUB_EVENT_NAME, E2E_IMPACT } = process.env;
	let paths = null;
	if (
		GITHUB_EVENT_NAME === 'pull_request' &&
		E2E_IMPACT &&
		Buffer.byteLength(E2E_IMPACT) <= 32768
	) {
		try {
			paths = JSON.parse(E2E_IMPACT);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
	}
	return plan(listed, readCosts(), paths);
}

function partitions(schedule, shard, a11y, native) {
	const lane = schedule.lanes[shard - 1];
	const passes = [];
	if (lane.a11y) passes.push({ name: 'a11y', assigned: ids(a11y.tests) });
	if (schedule.mode === 'native') passes.push({ name: 'native', assigned: ids(native.tests) });
	else
		for (const name of ['priority', 'remainder']) {
			if (lane[name].length) passes.push({ name, assigned: lane[name] });
		}
	return { planDigest: schedule.planDigest, passes };
}

async function discover(lane, run) {
	for (const path of [
		'apps/backend/config.json',
		'apps/backend/auth_tokens.json',
		'apps/backend/.e2e-auth-token',
		'packages/i18n/generated/eager.js',
	]) {
		const info = lstatSync(path);
		assert(info.isFile() && info.size > 0, `missing seed: ${path}`);
	}
	const where = `${root}/list-${lane?.id ?? 'reference'}`;
	mkdirSync(where);
	async function list(project, filters, file) {
		try {
			const { exit } = await child([...command, ...filters, '--list', `--reporter=${receipts}`], {
				CERAUI_LIST_FILE: file,
			});
			assert.equal(exit, 0, 'Playwright list failed');
			return census(run, project, json(file));
		} catch (error) {
			rmSync(file, { force: true });
			throw error;
		}
	}
	const referenceData = { plans: {} };
	for (const [project, total] of widths) {
		if (lane && lane.project !== project) continue;
		const listed = await list(
			project,
			[...functional, `--project=${project}`],
			`${where}/functional-${project}.json`,
		);
		referenceData[project] = listed;
		if (project === 'desktop' && (!lane || lane.shard === 1))
			referenceData.a11y = await list(
				project,
				['a11y.spec.ts', '--project=desktop'],
				`${where}/a11y.json`,
			);
		const assignment = schedule(listed);
		if (assignment.reason) console.warn(`${project}: native sharding (${assignment.reason})`);
		for (const { shard } of assignment.lanes) {
			if (lane && shard !== lane.shard) continue;
			const id = `${project}-${shard}`;
			let native;
			if (assignment.mode === 'native') {
				const file = `${where}/${id}.json`;
				native = await list(project, args({ project, total, shard }), file);
			}
			referenceData.plans[id] = partitions(assignment, shard, referenceData.a11y, native);
		}
	}
	writeReceipt(lane ? `${where}/input.json` : reference, referenceData);
}

function checkTimings(pass, previousEnd) {
	const times = new Map(pass.timings.map((t) => [`${t.id}:${t.retry}`, t]));
	assert.equal(times.size, pass.timings.length, 'duplicate timing');
	let end = previousEnd;
	for (const row of pass.results) {
		assert(row.attempts.length, 'missing attempts');
		for (const [index, a] of row.attempts.entries()) {
			assert(
				a.started === true && a.ended === true && a.retry === index && a.status,
				'incomplete attempt',
			);
			const key = `${row.id}:${index}`;
			const t = times.get(key);
			assert(
				t &&
					t.project === row.project &&
					['passed', 'failed', 'skipped'].includes(t.expectedStatus) &&
					Number.isFinite(t.start) &&
					Number.isFinite(t.end) &&
					t.start >= previousEnd &&
					t.end >= t.start,
				'invalid timing or overlapping passes',
			);
			end = Math.max(end, t.end);
			times.delete(key);
		}
	}
	assert.equal(times.size, 0, 'extra timing');
	return end;
}

async function execute(lane, listed, pass) {
	const { id, total } = lane;
	const { name, assigned } = pass;
	const label = `${name}-${id}-of-${total}`;
	const prefix = `${root}/${label}`;
	assert(!readdirSync(root).some((file) => file.startsWith(label)), `stale pass: ${label}`);
	const access = name === 'a11y';
	const partition = !access && name !== 'native' ? `${prefix}.partition.json` : '';
	try {
		if (partition) writeReceipt(partition, { tests: ids(listed.tests), assigned });
		const blob = `${prefix}-blob/${id}-${name}.zip`;
		const started = Date.now();
		const { exit } = await child(
			[
				...command,
				...(access ? ['a11y.spec.ts', '--project=desktop'] : args(lane)),
				`--output=${prefix}-output`,
				`--reporter=line,json,blob,${reporter}`,
			],
			{
				CERAUI_PARTITION: partition,
				CERAUI_REPORT: `${prefix}.receipt.json`,
				PLAYWRIGHT_JSON_OUTPUT_FILE: `${prefix}.json`,
				PLAYWRIGHT_BLOB_OUTPUT_FILE: blob,
			},
			{ timeout: 1800000 },
		);
		const finished = Date.now();
		const { results, status, timings } = json(`${prefix}.receipt.json`);
		assert.deepEqual(ids(results).sort(), assigned.toSorted(), 'pass membership');
		const expected = listed.tests.filter((t) => assigned.includes(t.id));
		assert.deepEqual(census(listed.run, lane.project, results).tests, expected, 'pass identities');
		assert(json(`${prefix}.json`).suites.length, 'empty timing report');
		const blobHash = blobDigest(blob);
		copyFileSync(
			blob,
			`${root}/artifacts/${artifact(lane)}/${id}-${name}.zip`,
			constants.COPYFILE_EXCL,
		);
		if (
			exit !== 0 ||
			status !== 'passed' ||
			results.some((r) => !['expected', 'flaky', 'skipped'].includes(r.outcome))
		) {
			console.error(`${label} failed: exit ${exit}, status ${status}`);
			process.exitCode = 1;
		}
		return { ...pass, blobDigest: blobHash, status, results, timings, started, finished, exit };
	} catch (error) {
		// Only this pass owns these paths. Keep completed passes, including
		// genuine test failures, available for the diagnostic merge.
		for (const suffix of ['.receipt.json', '.json', '.partition.json', '-blob', '-output'])
			rmSync(prefix + suffix, { recursive: true, force: true });
		throw error;
	}
}

async function runLane(lane, run) {
	const { project, shard, id, total } = lane;
	const input = json(`${root}/list-${id}/input.json`);
	const listed = input[project];
	const assignment = schedule(listed);
	const { planDigest, passes } = input.plans[id];
	assert.deepEqual(listed.run, run, 'stale run');
	assert.equal(assignment.planDigest, planDigest, 'stale plan');
	const { a11y } = input;
	if (a11y) assert.deepEqual(a11y.run, run, 'stale accessibility');
	const native =
		assignment.mode === 'native'
			? census(run, project, json(`${root}/list-${id}/${id}.json`))
			: null;
	assert.deepEqual(
		input.plans[id],
		partitions(assignment, shard, a11y, native),
		'stale partitions',
	);
	mkdirSync(`${root}/artifacts`, { recursive: true });
	const dir = `${root}/artifacts/${artifact(lane)}`;
	mkdirSync(dir);
	const completed = [];
	let end = 0;
	for (const pass of passes) {
		const result = await execute(lane, pass.name === 'a11y' ? a11y : listed, pass);
		end = checkTimings(result, end);
		completed.push(result);
	}
	writeReceipt(`${dir}/lane.json`, { ...listed, shard, a11y, planDigest, passes: completed });
	const times = completed.flatMap((pass) => {
		const rows = new Map(pass.results.map((row) => [row.id, row]));
		return pass.timings.map((t) => ({
			...t,
			step: pass.name,
			status: rows.get(t.id).attempts[t.retry].status,
		}));
	});
	// Project one worker expectation per attempt for shadow, without mutating v1.
	const report = shadow(
		assignment,
		times
			.filter((t) => t.step !== 'a11y')
			.map((t) => ({
				project,
				id: t.id,
				expectedStatus: t.expectedStatus,
				attempts: [{ ...t, started: true }],
			})),
	);
	const relevant = new Set(assignment.lanes.flatMap((l) => l.priority));
	const executed = times.filter((t) => t.status !== 'skipped');
	const firstRelevant =
		executed.filter((t) => relevant.has(t.id)).sort((a, b) => a.start - b.start)[0] ?? null;
	const firstFailure =
		executed.filter((t) => t.status !== t.expectedStatus).sort((a, b) => a.end - b.end)[0] ?? null;
	writeReceipt(`${root}/shadow-${id}-of-${total}.json`, {
		...report,
		run,
		planDigest,
		reason: assignment.reason,
		firstRelevant,
		firstFailure,
		times,
		passes: completed.map(({ name, started, finished, timings, exit }) => ({
			step: name,
			started,
			finished,
			exit,
			startupMs: Math.min(...timings.map((t) => t.start)) - started,
			teardownMs: finished - Math.max(...timings.map((t) => t.end)),
		})),
	});
}

function collect(dir, rejected) {
	const source = `${root}/artifacts`;
	const files = new Map();
	for (const name of readdirSync(source)) {
		const match = /^e2e-lane-(desktop|mobile)-([1-5])-of-([35])$/u.exec(name);
		const folder = `${source}/${name}`;
		if (
			!match ||
			Number(match[3]) !== widths.get(match[1]) ||
			Number(match[2]) > Number(match[3]) ||
			!lstatSync(folder).isDirectory()
		) {
			rejected.push({ file: name, reason: 'invalid lane artifact' });
			continue;
		}
		const id = `${match[1]}-${match[2]}`;
		mkdirSync(`${dir}/${id}`);
		for (const file of readdirSync(folder)) {
			const path = `${folder}/${file}`;
			if (!lstatSync(path).isFile()) {
				rejected.push({ file, reason: 'invalid artifact entry' });
				continue;
			}
			const copy = `${dir}/${id}/${file}`;
			copyFileSync(path, copy, constants.COPYFILE_EXCL);
			if (!file.endsWith('.zip')) continue;
			if (files.has(file)) {
				rejected.push({ file, reason: 'EEXIST: blob filename collision' });
				files.set(file, null);
			} else files.set(file, copy);
		}
	}
	return [...files.values()].filter(Boolean);
}

async function replay(paths, html) {
	const pool = mkdtempSync(`${root}/replay-`);
	try {
		for (const path of paths)
			copyFileSync(path, `${pool}/${basename(path)}`, constants.COPYFILE_EXCL);
		const output = `${pool}/replayed.json`;
		const { exit } = await child(
			[
				'node',
				'node_modules/@playwright/test/cli.js',
				'merge-reports',
				`--reporter=${html ? 'html,' : ''}${reporter}`,
				pool,
			],
			{
				CERAUI_REPORT: output,
				PLAYWRIGHT_HTML_OPEN: 'never',
				PLAYWRIGHT_HTML_OUTPUT_DIR: `${pool}/html`,
			},
			{ timeout: 300000, cwd: frontend },
		);
		if (exit !== 0) return null;
		if (html) {
			assert(lstatSync(`${pool}/html/index.html`).size, 'empty HTML');
			cpSync(`${pool}/html`, `${frontend}/playwright-report`, { recursive: true });
		}
		return json(output);
	} finally {
		rmSync(pool, { recursive: true, force: true });
	}
}

async function merge(run) {
	const dir = `${root}/verified`;
	mkdirSync(dir);
	const rejected = [];
	let paths = [];
	for (const path of collect(dir, rejected)) {
		const { exit } = await child(['unzip', '-tqq', path], {}, { timeout: 30000 });
		if (exit === 0) paths.push(path);
		else rejected.push({ file: basename(path), reason: 'corrupt blob ZIP' });
	}
	let report = paths.length ? await replay(paths, true) : null;
	// Only a failed replay pays for per-archive diagnosis. Never retry a gate:
	// even a successful partial replay is diagnostic evidence only.
	if (!report) {
		rejected.push({ file: null, reason: 'blob merge failed' });
		const readable = [];
		for (const path of paths) {
			if (await replay([path], false)) readable.push(path);
			else rejected.push({ file: basename(path), reason: 'unreadable blob' });
		}
		paths = readable;
		if (paths.length) report = await replay(paths, true);
	}
	if (report) {
		const { results, status } = report;
		writeReceipt(`${dir}/merged.json`, { version: 1, run, status, results });
	}
	if (rejected.length) {
		const diagnostic = { rejected, included: paths.map((path) => basename(path)) };
		writeReceipt(`${dir}/diagnostic.json`, diagnostic);
		assert.fail(JSON.stringify(diagnostic));
	}
	const { timings } = report;
	const verified = await child(
		[process.execPath, receipts, 'verify', dir, reference],
		{},
		{ timeout: 300000, capture: true },
	);
	assert.equal(verified.exit, 0, 'receipt verification failed');
	const stats = JSON.parse(verified.stdout);
	const expected = json(reference);
	const recorded = [];
	for (const project of widths.keys()) {
		const planned = schedule(expected[project]);
		for (const { shard } of planned.lanes) {
			const id = `${project}-${shard}`;
			const lane = json(`${dir}/${id}/lane.json`);
			assert.equal(lane.planDigest, planned.planDigest, 'stale plan');
			if (planned.mode === 'balanced')
				assert.deepEqual(expected.plans[id], partitions(planned, shard, expected.a11y));
			let end = 0;
			for (const pass of lane.passes) {
				assert.equal(pass.exit, 0, 'failed child');
				end = checkTimings(pass, end);
				recorded.push(...pass.timings);
			}
		}
	}
	const byAttempt = (a, b) =>
		a.project.localeCompare(b.project) || a.id.localeCompare(b.id) || a.retry - b.retry;
	assert.deepEqual(recorded.sort(byAttempt), timings.sort(byAttempt), 'replayed timing mismatch');
	process.stdout.write(`${JSON.stringify(stats)}\n`);
}

if (import.meta.main) {
	try {
		assert.equal(prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0), 0, 'cannot supervise lane descendants');
		lstatSync(`/proc/self/task/${process.pid}/children`);
		const [action, ...extra] = process.argv.slice(2);
		assert.equal(extra.length, 0);
		assert.equal(process.env.CI, 'true');
		const run = runIdentity();
		if (action === 'merge') await merge(run);
		else {
			assert.equal(process.env.CERAUI_E2E_ISOLATED, '1');
			assert(!process.env.E2E_VISUAL_HOST, 'unexpected visual filter');
			if (action === 'list') {
				mkdirSync(root, { recursive: true });
				const scoped = ['PROJECT', 'SHARD', 'TOTAL_SHARDS'].some(
					(k) => process.env[k] !== undefined,
				);
				await discover(scoped ? matrix() : null, run);
			} else {
				assert.equal(action, 'run', 'usage: list|run|merge');
				await runLane(matrix(), run);
			}
		}
	} catch (error) {
		console.error(error.message, 'Re-run all jobs in a single full attempt. Do not mix artifacts.');
		process.exitCode = 1;
	}
}
