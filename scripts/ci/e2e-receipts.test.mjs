import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import {
	blobDigest,
	compareSkips,
	identity,
	census as makeCensus,
	verify,
	writeReceipt,
} from './e2e-receipts.mjs';

const cli = resolve(import.meta.dirname, 'e2e-receipts.mjs');
const hash = (data) => createHash('sha256').update(data).digest('hex');
const run = {
	sha: 'a'.repeat(40),
	runId: '123',
	attempt: '2',
	lockDigest: hash('lock'),
	configDigest: hash('config'),
};
const env = {
	...process.env,
	CI: 'true',
	GITHUB_SHA: run.sha,
	GITHUB_RUN_ID: run.runId,
	GITHUB_RUN_ATTEMPT: run.attempt,
	CERAUI_E2E_ISOLATED: '1',
};
const dir = '.ci-evidence/receipts';
const verifyArgs = ['verify', dir, `${dir}.expected.json`];
const load = (path) => JSON.parse(readFileSync(path, 'utf8'));
function tiny(cwd) {
	const frontend = `${cwd}/apps/frontend`;
	symlinkSync(resolve('apps/frontend/node_modules'), `${frontend}/node_modules`, 'dir');
	mkdirSync(`${frontend}/tests/e2e`, { recursive: true });
	mkdirSync(`${cwd}/apps/backend`);
	mkdirSync(`${cwd}/packages/i18n/generated`, { recursive: true });
	for (const file of [
		'apps/backend/config.json',
		'apps/backend/auth_tokens.json',
		'apps/backend/.e2e-auth-token',
		'packages/i18n/generated/eager.js',
	])
		writeFileSync(`${cwd}/${file}`, '{}');
	writeFileSync(
		`${frontend}/playwright.config.ts`,
		`export default {fullyParallel:true,testDir:'tests/e2e',projects:[{name:'desktop'},{name:'mobile'}]}`,
	);
	const header = `import {test} from '@playwright/test';`;
	writeFileSync(
		`${frontend}/tests/e2e/a11y.spec.ts`,
		`${header}
		test('@a11y check',()=>{});
		test('@gallery other',()=>{});`,
	);
	writeFileSync(
		`${frontend}/tests/e2e/demo.spec.ts`,
		`${header}
		test.describe('outer',()=>test.describe('inner',()=>{
			test('new case',()=>{throw Error('must only list')});
			test.skip('static',()=>{});
			test.fail('expected',()=>{});
		}));
		for (const tag of ['@visual','@a11y','@gallery','@premigration-upgrade']) test(tag,()=>{});`,
	);
}
test(
	'list uses the installed Playwright on independent, unsharded functional and accessibility suites',
	() =>
		sandbox((cwd) => {
			tiny(cwd);
			for (const scope of ['mobile', 'desktop', 'a11y']) {
				const out = invoke(cwd, ['list', scope, scope]);
				expect(out.stderr).toBe('');
				expect(out.status).toBe(0);
				const data = load(`${cwd}/${scope}`);
				const project = scope === 'mobile' ? 'mobile' : 'desktop';
				expect(data.run).toEqual({
					...run,
					configDigest: hash(readFileSync(`${cwd}/apps/frontend/playwright.config.ts`)),
				});
				expect(data.project).toBe(project);
				expect(
					data.tests
						.map(({ id, ...fields }) => {
							expect(id).toMatch(/^[a-f0-9]+-[a-f0-9]+$/u);
							return fields;
						})
						.sort((a, b) => a.expectedStatus.localeCompare(b.expectedStatus)),
				).toEqual(
					scope === 'a11y'
						? [
								{
									project,
									file: 'apps/frontend/tests/e2e/a11y.spec.ts',
									titles: ['@a11y check'],
									repeatEachIndex: 0,
									expectedStatus: 'passed',
								},
							]
						: [
								['expected', 'failed'],
								['new case', 'passed'],
								['static', 'skipped'],
							].map(([name, expectedStatus]) => ({
								project,
								file: 'apps/frontend/tests/e2e/demo.spec.ts',
								titles: ['outer', 'inner', name],
								repeatEachIndex: 0,
								expectedStatus,
							})),
				);
				expect(data.censusDigest).toBe(hash(JSON.stringify(data.tests)));
			}
		}),
	100000,
);
test(
	'blob replay preserves declared skips and failures, not later runtime annotations',
	() =>
		sandbox((cwd) => {
			tiny(cwd);
			const frontend = resolve(cwd, 'apps/frontend');
			writeFileSync(
				`${frontend}/tests/e2e/demo.spec.ts`,
				`
		import {test} from '@playwright/test';
		test.skip('declared',()=>{});
		test.fixme('pending',()=>{});
		test.fail('known failure',()=>{throw Error('expected')});
		test('conditional',()=>{test.skip(true,'not available')});`,
			);
			const list = invoke(cwd, ['list', 'desktop', 'listed']);
			expect(list.status).toBe(0);
			for (const args of [
				['test', 'demo.spec.ts', '--project=desktop', '--workers=1', '--reporter=blob'],
				['merge-reports', `--reporter=${cli}`, 'blob-report'],
			]) {
				const child = spawnSync('node', ['node_modules/@playwright/test/cli.js', ...args], {
					cwd: frontend,
					env: {
						...env,
						CERAUI_LIST_FILE: `${frontend}/replayed.json`,
						PLAYWRIGHT_BLOB_OUTPUT_DIR: `${frontend}/blob-report`,
					},
					timeout: 30000,
					killSignal: 'SIGKILL',
					encoding: 'utf8',
				});
				expect(child.status, child.stderr).toBe(0);
			}
			const replayed = load(`${frontend}/replayed.json`);
			expect(replayed.map((t) => [t.titles[0], t.expectedStatus])).toEqual([
				['declared', 'skipped'],
				['pending', 'skipped'],
				['known failure', 'failed'],
				['conditional', 'passed'],
			]);
			expect(makeCensus(load(`${cwd}/listed`).run, 'desktop', replayed)).toEqual(
				load(`${cwd}/listed`),
			);
		}),
	100000,
);
test(
	'list refuses stale discovery, invalid scope, local and unseeded trees and failed collection',
	() =>
		sandbox((cwd) => {
			tiny(cwd);
			const args = ['list', 'desktop', 'out'];
			for (const field of ['CI', 'CERAUI_E2E_ISOLATED'])
				expect(invoke(cwd, args, { ...env, [field]: '0' }).status).toBe(1);
			expect(invoke(cwd, ['list', '*', 'out']).stderr).toContain('invalid project');
			expect(existsSync(`${cwd}/out.list.json`)).toBe(false);
			writeFileSync(`${cwd}/out.list.json`, '[]');
			expect(invoke(cwd, args).stderr).toContain('stale list');
			rmSync(`${cwd}/out.list.json`);
			for (const file of [
				'apps/backend/config.json',
				'apps/backend/auth_tokens.json',
				'apps/backend/.e2e-auth-token',
				'packages/i18n/generated/eager.js',
			]) {
				writeFileSync(`${cwd}/${file}`, '');
				expect(invoke(cwd, args).stderr).toContain('missing seed');
				writeFileSync(`${cwd}/${file}`, '{}');
			}
			writeFileSync(
				`${cwd}/apps/frontend/tests/e2e/broken.spec.ts`,
				"throw Error('collection failed')",
			);
			const failed = invoke(cwd, args);
			expect(failed.status).toBe(1);
			expect(failed.stderr).toContain('Playwright list failed');
			expect(failed.stderr).toContain('Re-run all jobs in a single full attempt.');
			expect(existsSync(`${cwd}/out.list.json`)).toBe(false);
		}),
	100000,
);
for (const signal of ['SIGTERM', 'SIGINT', 'timeout']) {
	test(
		`list cancellation ${signal} stops the whole discovery group before returning`,
		() =>
			sandbox((cwd) => {
				tiny(cwd);
				// Fire the real deadline callback at readiness, without waiting 120s.
				if (signal === 'timeout')
					writeFileSync(
						`${cwd}/clock.mjs`,
						`
					const original=setTimeout, clear=clearTimeout;
					const listeners=()=>['SIGINT','SIGTERM'].map(s=>process.listenerCount(s)).join(',');
					const initial=listeners();
					let timer;
					globalThis.setTimeout=(callback,delay,...args)=>{
						if(delay!==120000)return original(callback,delay,...args);
						process.once('SIGUSR2',callback);
						timer=original(callback,delay,...args);
						timer.unref();
						return timer;
					};
					globalThis.clearTimeout=id=>{
						if(id===timer)timer=null;
						clear(id);
					};
					process.on('exit',()=>{
						if(timer===null&&listeners()===initial)console.error('discovery cleanup complete');
					});`,
					);
				// Hold the real config loader open. The grandchild signals readiness only
				// after it can respond to a post-return write request.
				writeFileSync(
					`${cwd}/apps/frontend/playwright.config.ts`,
					`
			import {spawn} from 'node:child_process';
			import {writeFileSync} from 'node:fs';
			writeFileSync(process.env.CERAUI_LIST_FILE,'partial');
			spawn(process.execPath,['-e',\`
				process.on('SIGUSR2',()=>{require('node:fs').writeFileSync('late','late');process.exit(0)});
				console.log('READY',process.ppid,process.pid);
				setTimeout(()=>process.exit(1),15000);
			\`],{stdio:'inherit'});
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);
			// A wrapper that only waits for natural exit must not pass as cancellation.
			writeFileSync('loader-finished','not cancelled');
			export default {testDir:'tests/e2e'};`,
				);
				const probe = spawnSync(
					'node',
					[
						'-e',
						`
			const {spawn}=require('node:child_process');
			const fs=require('node:fs');
			const clock=process.argv[3]==='timeout';
			const child=spawn(process.argv[1],[...(clock?['--preload','./clock.mjs']:[]),process.argv[2],'list','desktop','out'],{stdio:['ignore','pipe','inherit']});
			let pids=[],text='';
			child.stdout.on('data',chunk=>{
				text+=chunk;
				const ready=/READY (\\d+) (\\d+)\\n/.exec(text);
				if(ready&&!pids.length){
					pids=ready.slice(1).map(Number);
					child.kill(clock?'SIGUSR2':process.argv[3]);
				}
			});
			child.on('exit',(code,signal)=>{
				const alive=pids.filter(pid=>{
					try{return !fs.readFileSync('/proc/'+pid+'/stat','utf8').includes(') Z ')}
					catch(e){if(e.code!=='ENOENT'&&e.code!=='ESRCH')throw e;return false}
				});
				for(const pid of alive)try{process.kill(pid,pid===pids[1]?'SIGUSR2':'SIGKILL')}catch{}
				let groupGone=false;
				if(pids.length)try{process.kill(-pids[0],0)}catch(e){groupGone=e.code==='ESRCH'}
				console.log(JSON.stringify({code,signal,ready:pids.length,alive,groupGone}));
			});
		`,
						process.execPath,
						cli,
						signal,
					],
					{ cwd, env, encoding: 'utf8', timeout: 25000, killSignal: 'SIGKILL' },
				);
				expect(probe.status, probe.stderr).toBe(0);
				const result = JSON.parse(probe.stdout);
				expect(result.ready).toBe(2);
				expect(result.alive).toEqual([]);
				expect(result.groupGone).toBe(true);
				expect(existsSync(`${cwd}/apps/frontend/loader-finished`)).toBe(false);
				expect(result.code).toBe(1);
				expect(probe.stderr).toContain(signal);
				if (signal === 'timeout') expect(probe.stderr).toContain('discovery cleanup complete');
				for (const path of ['out', 'out.list.json', 'apps/frontend/late'])
					expect(existsSync(`${cwd}/${path}`)).toBe(false);
			}),
		30000,
	);
}
test('strict CLI and current attempt binding', () =>
	sandbox((cwd) => {
		const set = fixture();
		materialize(`${cwd}/${dir}`, set);
		for (const args of [
			['bad', dir],
			['verify', dir],
			['verify', dir, 'other'],
			['verify', dir, '', 'extra'],
			[...verifyArgs, 'extra'],
			['list', dir],
		]) {
			const out = invoke(cwd, args);
			expect(out.status).toBe(1);
			if (args.length < 4) expect(out.stderr).toContain('usage:');
		}
		for (const key of ['GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) {
			const output = invoke(cwd, verifyArgs, { ...env, [key]: '0' });
			expect(output.status).toBe(1);
			expect(output.stderr).toContain('did not match the regular expression');
		}
		expect(invoke(cwd, verifyArgs, { ...env, GITHUB_RUN_ATTEMPT: '3' }).status).toBe(1);
		const foreign = invoke(cwd, verifyArgs, { ...env, GITHUB_RUN_ID: '456' });
		expect(foreign.status).toBe(1);
		expect(foreign.stderr).toContain('runId');
		expect(invoke(cwd, verifyArgs, { ...env, GITHUB_SHA: 'b'.repeat(40) }).stderr).toContain(
			'run.sha',
		);
		expect(invoke(cwd, ['wrong', dir, verifyArgs[2]]).stderr).toContain('usage:');
		rmSync(`${cwd}/${dir}/merged.json`);
		expect(invoke(cwd, verifyArgs).stderr).toContain('lane set');
		rmSync(`${cwd}/${dir}`, { recursive: true });
		mkdirSync(`${cwd}/${dir}`);
		expect(invoke(cwd, verifyArgs).stderr).toContain('desktop-1/lane.json');
	}));
test('census canonicalizes order, not nested titles, repeated cases or skip precedence', () => {
	const a = receipt('desktop', 'a');
	const b = { ...a, id: 'b', repeatEachIndex: 1 };
	const c = { ...a, id: 'c', titles: ['suite a'] };
	const d = { ...a, id: 'd', file: 'apps/frontend/tests/e2e/d.spec.ts' };
	expect(makeCensus(run, 'desktop', [b, c, a, d])).toEqual(census([a, b, c, d]));
	expect(
		identity(
			{
				titlePath: () => ['', 'desktop', 'a.spec.ts', ...a.titles],
				location: { file: resolve(a.file) },
				id: 'a',
				repeatEachIndex: 1,
				expectedStatus: 'skipped',
				annotations: [{ type: 'fail' }],
			},
			process.cwd(),
		),
	).toEqual({ ...a, repeatEachIndex: 1, expectedStatus: 'skipped' });
	expect(() => makeCensus(run, 'dev', [{ ...a, project: 'dev' }])).toThrow();
	expect(() => makeCensus(run, 'desktop', [])).toThrow();
	expect(() => makeCensus(run, 'desktop', { length: 1 })).toThrow('empty or invalid list');
	for (const change of [
		{ project: 'mobile' },
		{ file: '/tmp/a.spec.ts' },
		{ file: 'apps/frontend/tests/e2e/../a.spec.ts' },
		{ file: 'apps/frontend/tests/e2e/bad\0name.spec.ts' },
		{ titles: [] },
		{ titles: [' '] },
		{ titles: ['valid suite', ''] },
		{ titles: [3] },
		{ id: '' },
		{ id: '   ' },
		{ repeatEachIndex: 0.2 },
		{ repeatEachIndex: -1 },
		{ expectedStatus: 'interrupted' },
	])
		expect(() => makeCensus(run, 'desktop', [{ ...a, ...change }])).toThrow();
	for (const change of [{ id: 'b' }, { titles: ['other'] }])
		expect(() => makeCensus(run, 'desktop', [a, { ...a, ...change }])).toThrow('ambiguous');
});
test('exclusive receipt writer and nonempty regular blobs', () =>
	sandbox((cwd) => {
		const file = `${cwd}/result`;
		writeReceipt(file, run);
		expect(() => writeReceipt(file, {})).toThrow();
		expect(load(file)).toEqual(run);
		symlinkSync('result', `${cwd}/link`);
		expect(() => blobDigest(`${cwd}/link`)).toThrow('invalid blob');
		writeFileSync(file, '');
		expect(() => blobDigest(file)).toThrow('invalid blob');
	}));
function sandbox(fn) {
	mkdirSync('.ci-evidence', { recursive: true });
	const cwd = mkdtempSync('.ci-evidence/receipt-test-');
	try {
		mkdirSync(`${cwd}/apps/frontend`, { recursive: true });
		writeFileSync(`${cwd}/bun.lock`, 'lock');
		writeFileSync(`${cwd}/apps/frontend/playwright.config.ts`, 'config');
		return fn(cwd);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}
function invoke(cwd, args, variables = env) {
	return spawnSync(process.execPath, [cli, ...args], {
		cwd,
		env: variables,
		timeout: 30000,
		encoding: 'utf8',
	});
}
function receipt(project, id, expectedStatus = 'passed') {
	return {
		project,
		file: `apps/frontend/tests/e2e/${id}.spec.ts`,
		titles: ['suite', `case ${id}`],
		id,
		repeatEachIndex: 0,
		expectedStatus,
	};
}
function result(identity) {
	const status = identity.expectedStatus;
	return {
		...identity,
		attempts: [{ retry: 0, started: true, ended: true, status, reason: null }],
		outcome: status === 'skipped' ? 'skipped' : 'expected',
	};
}
function census(tests) {
	return {
		version: 1,
		run,
		project: tests[0].project,
		tests,
		censusDigest: hash(JSON.stringify(tests)),
	};
}
function fixture() {
	const lanes = [];
	for (const [project, count] of [
		['desktop', 5],
		['mobile', 3],
	]) {
		const tests = Array.from({ length: count }, (_, i) =>
			receipt(project, `${project}${i}`, ['passed', 'failed', 'skipped'][i] ?? 'passed'),
		);
		for (const [i, identity] of tests.entries()) {
			const row = result(identity);
			const name = project === 'desktop' ? 'remainder' : 'native';
			const pass = { name, assigned: [identity.id], status: 'passed', results: [row] };
			const lane = { ...census(tests), shard: i + 1, planDigest: hash(project), passes: [pass] };
			if (project === 'desktop' && i === 0) {
				const a = receipt(project, 'a11y');
				lane.a11y = census([a]);
				lane.passes.unshift({
					name: 'a11y',
					assigned: [a.id],
					status: 'passed',
					results: [result(a)],
				});
				row.attempts.unshift({ ...row.attempts[0], status: 'failed' });
				row.attempts[1].retry = 1;
				row.outcome = 'flaky';
			}
			if (project === 'desktop' && i === 3) {
				Object.assign(row.attempts[0], { status: 'skipped', reason: 'desktop layout unavailable' });
				row.outcome = 'skipped';
			}
			lanes.push(lane);
		}
	}
	const merged = {
		version: 1,
		run,
		status: 'passed',
		results: lanes.flatMap((l) => l.passes.flatMap((p) => p.results)),
	};
	return JSON.parse(JSON.stringify({ lanes, merged }));
}
function expectedInput({ lanes }) {
	const listed = (lane) => ({
		version: 1,
		run: lane.run,
		project: lane.project,
		tests: lane.tests,
		censusDigest: lane.censusDigest,
	});
	return {
		desktop: listed(lanes[0]),
		mobile: listed(lanes[5]),
		a11y: lanes[0].a11y,
		plans: Object.fromEntries(
			lanes.map((l) => [
				`${l.project}-${l.shard}`,
				{
					planDigest: l.planDigest,
					passes: l.passes.map(({ name, assigned }) => ({ name, assigned })),
				},
			]),
		),
	};
}
function blobEvents(project, rows) {
	const suites = rows.map((row) => {
		const location = { file: row.file.slice('apps/frontend/tests/e2e/'.length) };
		const annotations = { passed: [], skipped: [{ type: 'skip' }], failed: [{ type: 'fail' }] }[
			row.expectedStatus
		];
		const leaf = {
			testId: row.id,
			retries: 2,
			location,
			title: row.titles.at(-1),
			repeatEachIndex: row.repeatEachIndex,
			annotations,
		};
		return {
			title: location.file,
			entries: row.titles
				.slice(0, -1)
				.reduceRight((entries, title) => [{ title, entries }], [leaf]),
		};
	});
	const events = [
		{ method: 'onBlobReportMetadata', params: { version: 2 } },
		{ method: 'onConfigure', params: { config: { rootDir: '/fixture/tests/e2e' } } },
		{ method: 'onProject', params: { project: { name: project, suites } } },
		{ method: 'onBegin' },
	];
	for (const row of rows)
		for (const a of row.attempts) {
			const id = `${row.id}/${a.retry}`;
			const testId = row.id;
			events.push({
				method: 'onTestBegin',
				params: { testId, result: { id, retry: a.retry, workerIndex: 0 } },
			});
			const expectedStatus = a.status === 'skipped' ? 'skipped' : row.expectedStatus;
			const annotations = a.reason ? [{ type: 'skip', description: a.reason }] : [];
			events.push({
				method: 'onTestEnd',
				params: { test: { testId, expectedStatus }, result: { id, status: a.status, annotations } },
			});
		}
	return [...events, { method: 'onEnd', params: { result: { status: 'passed' } } }];
}
const archives = new Map();
function zip(cwd, events) {
	const content = events.map((e) => JSON.stringify(e)).join('\n');
	if (!archives.has(content)) {
		writeFileSync(`${cwd}/report.jsonl`, content);
		const child = spawnSync('zip', ['-q', '-', 'report.jsonl'], {
			cwd,
			env: process.env,
			timeout: 5000,
		});
		rmSync(`${cwd}/report.jsonl`);
		expect(child.status).toBe(0);
		archives.set(content, child.stdout);
	}
	return archives.get(content);
}
function materialize(root, { lanes, merged }, input = expectedInput(fixture())) {
	mkdirSync(resolve(root, '..'), { recursive: true });
	writeReceipt(`${root}.expected.json`, input);
	for (const lane of lanes) {
		const id = `${lane.project}-${lane.shard}`;
		mkdirSync(`${root}/${id}`, { recursive: true });
		for (const p of lane.passes) {
			const blob = `${id}-${p.name}.zip`;
			const bytes = zip(root, blobEvents(lane.project, p.results));
			writeFileSync(`${root}/${id}/${blob}`, bytes);
			p.blobDigest = hash(bytes);
		}
		writeFileSync(`${root}/${id}/lane.json`, JSON.stringify(lane));
	}
	writeFileSync(`${root}/merged.json`, JSON.stringify(merged));
}
function replay(set) {
	set.merged.results = set.lanes.flatMap((l) => l.passes.flatMap((p) => p.results)).reverse();
}
function collision() {
	const set = fixture();
	const id = 'desktop4';
	const mobile = receipt('mobile', id, 'skipped');
	const tests = [mobile, ...set.lanes[5].tests.slice(0, 2)];
	for (const lane of set.lanes.slice(5)) Object.assign(lane, census(tests));
	Object.assign(set.lanes[7].passes[0], { assigned: [id], results: [result(mobile)] });
	replay(set);
	set.merged = structuredClone(set.merged);
	return set;
}
test('colliding IDs never hide a missing desktop result', () =>
	sandbox((cwd) => {
		const set = collision();
		set.merged.results = set.merged.results.filter(
			(t) => t.project !== 'desktop' || t.id !== 'desktop4',
		);
		materialize(`${cwd}/${dir}`, set, expectedInput(set));
		const out = invoke(cwd, verifyArgs);
		expect(out.status).toBe(1);
		expect(out.stderr).toContain('merged missing identity desktop4');
	}));
test('colliding IDs retain complete results across projects in either order', () =>
	sandbox((cwd) => {
		const set = collision();
		materialize(`${cwd}/${dir}`, set, expectedInput(set));
		for (const results of [set.merged.results, set.merged.results.toReversed()]) {
			writeFileSync(`${cwd}/${dir}/merged.json`, JSON.stringify({ ...set.merged, results }));
			const out = invoke(cwd, verifyArgs);
			expect(out.status, out.stderr).toBe(0);
			expect(JSON.parse(out.stdout).tests).toBe(9);
		}
	}));
test('colliding ID with a changed title diagnoses identity, not the other project', () =>
	sandbox((cwd) => {
		const set = collision();
		set.merged.results.find((t) => t.id === 'desktop4' && t.project === 'mobile').titles = [
			'other',
		];
		materialize(`${cwd}/${dir}`, set, expectedInput(set));
		const out = invoke(cwd, verifyArgs);
		expect(out.status).toBe(1);
		expect(out.stderr).toContain('merged desktop4 identity');
	}));
function replaceArchive(root, lane, bytes) {
	const file = `${root}/${lane}/lane.json`;
	const data = load(file);
	const pass = data.passes.at(-1);
	writeFileSync(`${root}/${lane}/${lane}-${pass.name}.zip`, bytes);
	pass.blobDigest = hash(bytes);
	writeFileSync(file, JSON.stringify(data));
}
function serialFixture() {
	const set = fixture();
	const leader = set.lanes[0].tests[0];
	const follower = { ...leader, id: 'desktop5', titles: ['suite', 'follower'] };
	for (const lane of set.lanes.slice(0, 5)) Object.assign(lane, census([...lane.tests, follower]));
	const pass = set.lanes[0].passes[1];
	const row = result(follower);
	row.attempts[0].retry = 1;
	row.attempts.unshift({ ...row.attempts[0], retry: 0, status: 'skipped' });
	pass.assigned.push(row.id);
	pass.results.push(row);
	return set;
}
test('qualification cannot move an identical skip reason between colliding projects', () =>
	sandbox((cwd) => {
		const paths = [];
		for (const project of ['desktop', 'mobile']) {
			const set = collision();
			const row = receipt('mobile', 'desktop4');
			for (const lane of set.lanes.slice(5))
				Object.assign(lane, census([row, ...lane.tests.slice(1)]));
			set.lanes[7].passes[0].results = [result(row)];
			const skip = set.lanes[project === 'desktop' ? 4 : 7].passes[0].results[0];
			skip.outcome = 'skipped';
			Object.assign(skip.attempts[0], { status: 'skipped', reason: 'same' });
			for (const lane of set.lanes) lane.passes.at(-1).name = 'native';
			replay(set);
			const folder = `${cwd}/${project}`;
			materialize(folder, set, expectedInput(set));
			const expected = `${folder}.expected.json`;
			expect(verify(folder, run, expected).tests).toBe(9);
			paths.push({ dir: folder, run, expected });
		}
		expect(() => compareSkips(...paths)).toThrow('native skip control');
	}));
for (const [field, value] of [
	['file', 'apps/frontend/tests/e2e/other.spec.ts'],
	['titles', ['suite', 'changed']],
	['repeatEachIndex', 1],
	['project', 'mobile'],
]) {
	test(`assignment uses ${field} before accepting a wire ID`, () =>
		sandbox((cwd) => {
			const set = fixture();
			set.lanes[2].passes[0].results[0][field] = value;
			replay(set);
			materialize(`${cwd}/${dir}`, set);
			expect(() => verify(`${cwd}/${dir}`, run, `${cwd}/${dir}.expected.json`)).toThrow(
				'assignment desktop-3',
			);
		}));
}
test('a serial retry cannot use a failure from a previous retry index', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const follower = set.lanes[0].passes[1].results[1];
		follower.attempts.splice(1, 0, { ...follower.attempts[0], retry: 1 });
		follower.attempts[2].retry = 2;
		serialEvidence(`${cwd}/${dir}`, set, (e) => {
			e[10].params.result.workerIndex = -1;
			e[11].params.test.expectedStatus = 'passed';
		});
		expect(() => verify(`${cwd}/${dir}`, run, `${cwd}/${dir}.expected.json`)).toThrow(
			'no failed serial predecessor',
		);
	}));
test('an expected failure does not defer another member', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const leader = set.lanes[0].passes[1].results[0];
		leader.expectedStatus = 'failed';
		leader.attempts[1].status = 'failed';
		leader.outcome = 'expected';
		for (const lane of set.lanes.slice(0, 5)) {
			lane.tests[0].expectedStatus = 'failed';
			lane.censusDigest = hash(JSON.stringify(lane.tests));
		}
		serialEvidence(`${cwd}/${dir}`, set, () => undefined);
		expect(() => verify(`${cwd}/${dir}`, run, `${cwd}/${dir}.expected.json`)).toThrow(
			'no failed serial predecessor',
		);
	}));
// The generic ZIP builder emits one file entry per test. Real Playwright
// puts both serial members under a single enclosing describe node.
function serialArchive(root, events) {
	const suites = events[2].params.project.suites;
	const parent = suites[0].entries[0];
	parent.location = { file: 'desktop0.spec.ts', line: 1, column: 1 };
	parent.entries.push(...suites.pop().entries[0].entries);
	return zip(root, events);
}
function skipPeer(root, reasons) {
	const set = serialFixture();
	for (const lane of set.lanes) lane.passes.at(-1).name = 'native';
	const pass = set.lanes[0].passes[1];
	const [conditional, leader] = pass.results.toReversed();
	pass.results = [conditional, leader];
	conditional.attempts = reasons.map((reason, retry) => ({
		retry,
		started: true,
		ended: true,
		status: reason !== null ? 'skipped' : 'passed',
		reason: reason === true ? null : reason,
	}));
	conditional.outcome = reasons.at(-1) ? 'flaky' : 'expected';
	if (reasons.length === 3) {
		leader.attempts[1].retry = 2;
		leader.attempts.splice(1, 0, { ...leader.attempts[0], retry: 1 });
	}
	replay(set);
	materialize(root, set, expectedInput(set));
	const events = blobEvents('desktop', pass.results);
	for (const [retry, reason] of reasons.entries()) {
		if (reason === true) events[5 + 2 * retry].params.result.annotations = [{ type: 'fixme' }];
	}
	for (const suite of events[2].params.project.suites)
		suite.entries[0].entries[0].annotations.push({
			type: 'serial',
			location: { file: 'desktop0.spec.ts', line: 1, column: 1 },
		});
	const size = 2 * reasons.length;
	const ordered = reasons.flatMap((_, i) => {
		const n = 4 + 2 * i;
		return [...events.slice(n, n + 2), ...events.slice(n + size, n + size + 2)];
	});
	events.splice(4, size * 2, ...ordered);
	const name = `${root}/desktop-1/desktop-1-native.zip`;
	const bytes = serialArchive(root, events);
	writeFileSync(name, bytes);
	pass.blobDigest = hash(bytes);
	writeFileSync(`${root}/desktop-1/lane.json`, JSON.stringify(set.lanes[0]));
	const expected = `${root}.expected.json`;
	expect(verify(root, run, expected).tests).toBe(10);
	return { dir: root, run, expected };
}
for (const [label, reasons] of [
	['introduced', ['reason', null, null]],
	['bare fixme', [true, null, null]],
	['changed', ['other', null, null]],
	['shifted', [null, 'reason', null]],
	['repeated', ['reason', 'reason', null]],
])
	test(`qualification rejects ${label} nonterminal skip evidence`, () =>
		sandbox((cwd) => {
			const reference = skipPeer(
				`${cwd}/native`,
				['introduced', 'bare fixme'].includes(label) ? [null, null, null] : ['reason', null, null],
			);
			const candidate = skipPeer(`${cwd}/planned`, reasons);
			expect(() => compareSkips(candidate, reference)).toThrow('native skip control');
		}));
test('qualification accepts matching pass then skip with a recorded flaky verdict', () =>
	sandbox((cwd) => {
		const a = skipPeer(`${cwd}/a`, [null, 'completed']);
		const b = skipPeer(`${cwd}/b`, [null, 'completed']);
		expect(() => compareSkips(a, b)).not.toThrow();
		for (const path of [`${a.dir}/desktop-1/lane.json`, `${a.dir}/merged.json`]) {
			const data = load(path);
			(data.results ?? data.passes[1].results).find((t) => t.id === 'desktop5').outcome =
				'expected';
			writeFileSync(path, JSON.stringify(data));
		}
		expect(() => verify(a.dir, run, a.expected)).toThrow('unrecorded flaky outcome');
	}));
test('qualification ignores a workerless deferral that ends in a genuine pass', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const root = `${cwd}/planned`;
		serialEvidence(root, set, () => undefined);
		const native = skipPeer(`${cwd}/native`, [null, null]);
		expect(() =>
			compareSkips({ dir: root, expected: `${root}.expected.json`, run }, native),
		).not.toThrow();
	}));
function serialEvidence(root, set, edit) {
	replay(set);
	materialize(root, set, expectedInput(set));
	const events = blobEvents('desktop', set.lanes[0].passes[1].results);
	for (const suite of events[2].params.project.suites) {
		let leaf = suite;
		while (leaf.entries) leaf = leaf.entries[0];
		leaf.annotations.push({
			type: 'serial',
			location: { file: 'desktop0.spec.ts', line: 1, column: 1 },
		});
	}
	// First leader, deferred follower, then both on retry 1.
	events.splice(8, 0, ...events.splice(6, 2));
	events[6].params.result.workerIndex = -1;
	events[7].params.test.expectedStatus = 'passed';
	edit(events);
	replaceArchive(root, 'desktop-1', serialArchive(root, events));
}
test('a runtime expected failure cannot justify a workerless serial deferral', () =>
	sandbox((cwd) => {
		const root = `${cwd}/${dir}`;
		serialEvidence(root, serialFixture(), (events) => {
			events[5].params.test.expectedStatus = 'failed';
			events[5].params.result.annotations = [{ type: 'fail' }];
		});
		expect(() => verify(root, run, `${root}.expected.json`)).toThrow(
			'no failed serial predecessor',
		);
	}));
test('serial deferral is attempted twice but counted once and never reported as a runtime skip', () =>
	sandbox((cwd) => {
		const root = `${cwd}/${dir}`;
		serialEvidence(root, serialFixture(), () => undefined);
		const stats = verify(root, run, `${root}.expected.json`);
		expect(stats.tests).toBe(10);
		expect(stats.retries).toBe(2);
		expect(stats.runtimeSkips).toEqual([{ id: 'desktop3', reason: 'desktop layout unavailable' }]);
	}));
test('serial witness comes from the outer suite even for a nested serial member', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const follower = set.lanes[0].passes[1].results[1];
		follower.titles = ['suite', 'inner', 'follower'];
		for (const lane of set.lanes.slice(0, 5)) {
			lane.tests.at(-1).titles = follower.titles;
			lane.censusDigest = hash(JSON.stringify(lane.tests));
		}
		const root = `${cwd}/${dir}`;
		serialEvidence(root, set, (e) => {
			const inner = e[2].params.project.suites[1].entries[0].entries[0];
			inner.location = { file: 'desktop0.spec.ts', line: 2, column: 1 };
			inner.entries[0].annotations.push({ type: 'serial', location: inner.location });
		});
		expect(verify(root, run, `${root}.expected.json`).tests).toBe(10);
	}));
test('serial siblings with identical coordinates have distinct owners', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const [leader, tail] = set.lanes[0].passes[1].results;
		tail.titles = ['beta', 'tail'];
		for (const lane of set.lanes.slice(0, 5)) {
			lane.tests.at(-1).titles = tail.titles;
			lane.censusDigest = hash(JSON.stringify(lane.tests));
		}
		const root = `${cwd}/${dir}`;
		replay(set);
		materialize(root, set, expectedInput(set));
		const e = blobEvents('desktop', [leader, tail]);
		const files = e[2].params.project.suites;
		files[0].entries.push(...files.pop().entries);
		const location = { file: 'desktop0.spec.ts', line: 3, column: 1 };
		for (const suite of files[0].entries) {
			suite.location = location;
			suite.entries[0].annotations = [{ type: 'serial', location }];
		}
		e[8].params.result.workerIndex = -1;
		e[9].params.test.expectedStatus = 'passed';
		replaceArchive(root, 'desktop-1', zip(root, e));
		expect(() => verify(root, run, `${root}.expected.json`)).toThrow(
			'no failed serial predecessor',
		);
	}));
test('serial retries preserve an earlier static skip and count it once', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const [leader, tail] = set.lanes[0].passes[1].results;
		tail.outcome = 'skipped';
		tail.expectedStatus = 'skipped';
		tail.attempts[1].status = 'skipped';
		for (const lane of set.lanes.slice(0, 5)) {
			lane.tests.at(-1).expectedStatus = 'skipped';
			lane.censusDigest = hash(JSON.stringify(lane.tests));
		}
		set.lanes[0].passes[1].results = [tail, leader];
		const root = `${cwd}/${dir}`;
		serialEvidence(root, set, (e) => {
			e[6].params.result.workerIndex = 0;
		});
		expect(verify(root, run, `${root}.expected.json`).staticSkips.toSorted()).toEqual([
			'desktop2',
			'desktop5',
			'mobile2',
		]);
	}));
test('serial worker skips cannot corroborate themselves', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const [leader, tail] = set.lanes[0].passes[1].results;
		leader.outcome = 'expected';
		leader.attempts[0].status = 'passed';
		tail.attempts[0].reason = 'intentional';
		const root = `${cwd}/${dir}`;
		serialEvidence(root, set, (e) => {
			e[6].params.result.workerIndex = 0;
			e[7].params.test.expectedStatus = 'skipped';
		});
		expect(() => verify(root, run, `${root}.expected.json`)).toThrow(
			'skipped retry outside failed serial group',
		);
	}));
test('deferred test cannot borrow evidence from a peer with fewer attempts', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const [leader, tail] = set.lanes[0].passes[1].results;
		leader.attempts = [{ ...leader.attempts[1], retry: 0 }];
		leader.outcome = 'expected';
		tail.attempts[1].retry = 2;
		tail.attempts.unshift({ ...tail.attempts[0], status: 'passed' });
		tail.attempts[1].retry = 1;
		const root = `${cwd}/${dir}`;
		replay(set);
		materialize(root, set, expectedInput(set));
		const e = blobEvents('desktop', [leader, tail]);
		for (const s of e[2].params.project.suites)
			s.entries[0].entries[0].annotations = [
				{ type: 'serial', location: { file: 'desktop0.spec.ts', line: 1, column: 1 } },
			];
		e[8].params.result.workerIndex = -1;
		e[9].params.test.expectedStatus = 'passed';
		replaceArchive(root, 'desktop-1', serialArchive(root, e));
		expect(() => verify(root, run, `${root}.expected.json`)).toThrow(
			'no failed serial predecessor',
		);
	}));
test('serial deferral retains the last verified expectation for its own test', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const [first, second] = set.lanes[0].passes[1].results;
		first.attempts.unshift({ ...first.attempts[1], retry: 0 });
		second.expectedStatus = 'failed';
		second.attempts[1].status = 'failed';
		second.attempts.unshift({ ...second.attempts[1], retry: 0 });
		for (const row of [first, second])
			row.attempts.forEach((attempt, i) => {
				attempt.retry = i;
			});
		for (const lane of set.lanes.slice(0, 5)) {
			lane.tests.at(-1).expectedStatus = 'failed';
			lane.censusDigest = hash(JSON.stringify(lane.tests));
		}
		const root = `${cwd}/${dir}`;
		replay(set);
		materialize(root, set, expectedInput(set));
		const events = blobEvents('desktop', [first, second]);
		for (const suite of events[2].params.project.suites)
			suite.entries[0].entries[0].annotations.push({
				type: 'serial',
				location: { file: 'desktop0.spec.ts', line: 1, column: 1 },
			});
		const firstAttempts = events.slice(4, 10);
		const secondAttempts = events.slice(10, 16);
		secondAttempts[2].params.result.workerIndex = -1;
		const deferred = secondAttempts[3].params.test;
		deferred.expectedStatus = 'failed';
		const chronological = [0, 2, 4].flatMap((i) => [
			...firstAttempts.slice(i, i + 2),
			...secondAttempts.slice(i, i + 2),
		]);
		events.splice(4, 12, ...chronological);
		replaceArchive(root, 'desktop-1', serialArchive(root, events));
		expect(verify(root, run, `${root}.expected.json`).retries).toBe(4);
		deferred.expectedStatus = 'passed';
		replaceArchive(root, 'desktop-1', zip(root, events));
		expect(() => verify(root, run, `${root}.expected.json`)).toThrow('invalid serial deferral');
	}));
for (const [fault, change, message] of [
	[
		'a later sibling despite earlier callback',
		(e) => {
			e[2].params.project.suites.reverse();
		},
		'no failed serial predecessor',
	],
	[
		'real worker',
		(e) => {
			e[6].params.result.workerIndex = 0;
		},
		'serial deferral has worker',
	],
	[
		'different serial location',
		(e) => {
			e[2].params.project.suites[1].entries[0].entries[0].annotations[0].location.line = 2;
		},
		'no failed serial predecessor',
	],
	[
		'no serial declaration',
		(e) => {
			for (const s of e[2].params.project.suites) s.entries[0].entries[0].annotations = [];
		},
		'no failed serial predecessor',
	],
	[
		'wrong annotation',
		(e) => {
			e[2].params.project.suites[0].entries[0].entries[0].annotations[0].type = 'slow';
		},
		'no failed serial predecessor',
	],
	[
		'reversed chronology',
		(e) => {
			e.splice(4, 0, ...e.splice(6, 2));
		},
		'no failed serial predecessor',
	],
	[
		'expected status rewrite',
		(e) => {
			e[7].params.test.expectedStatus = 'skipped';
		},
		'invalid serial deferral',
	],
	[
		'workerless terminal pass',
		(e) => {
			e[10].params.result.workerIndex = -1;
		},
		'missing worker',
	],
	[
		'fractional worker',
		(e) => {
			e[10].params.result.workerIndex = 0.5;
		},
		'missing worker',
	],
	[
		'missing terminal callback',
		(e) => {
			e.splice(11, 1);
		},
		'missing end',
	],
])
	test(`serial archive rejects ${fault}`, () =>
		sandbox((cwd) => {
			serialEvidence(`${cwd}/${dir}`, serialFixture(), change);
			const out = invoke(cwd, verifyArgs);
			expect(out.status).toBe(1);
			expect(out.stderr).toContain(message);
		}));
for (const [fault, change, message] of [
	[
		'missing end after deferral',
		(row) => {
			row.attempts[1].ended = false;
		},
		'missing end desktop5 retry 1',
	],
	[
		'wrong repeat',
		(row) => {
			row.repeatEachIndex = 1;
		},
		'no failed serial predecessor',
	],
	[
		'different file',
		(row) => {
			row.file = 'apps/frontend/tests/e2e/other.spec.ts';
		},
		'no failed serial predecessor',
	],
	[
		'wrong outcome',
		(row) => {
			row.outcome = 'flaky';
		},
		'outcome mismatch',
	],
	[
		'missing reason',
		(row) => {
			row.attempts[0].reason = undefined;
		},
		'unexplained runtime skip',
	],
	[
		'missing start',
		(row) => {
			row.attempts[0].started = false;
		},
		'missing start',
	],
	[
		'interruption',
		(row) => {
			row.attempts[0].status = 'interrupted';
		},
		'invalid attempt',
	],
])
	test(`serial identity refuses ${fault}`, () =>
		sandbox((cwd) => {
			const set = serialFixture();
			const follower = set.lanes[0].passes[1].results[1];
			change(follower);
			for (const lane of set.lanes.slice(0, 5)) {
				Object.assign(lane.tests.at(-1), {
					file: follower.file,
					repeatEachIndex: follower.repeatEachIndex,
				});
				lane.censusDigest = hash(JSON.stringify(lane.tests));
			}
			serialEvidence(`${cwd}/${dir}`, set, () => undefined);
			expect(() => verify(`${cwd}/${dir}`, run, `${cwd}/${dir}.expected.json`)).toThrow(message);
		}));
// The shape Playwright records when a file-level beforeAll fails outside a serial
// group: the hook step fails inside the first test, the next one has no worker.
function setupEvidence(root, edit = () => undefined, set = serialFixture()) {
	replay(set);
	materialize(root, set, expectedInput(set));
	const events = blobEvents('desktop', set.lanes[0].passes[1].results);
	const [file, ...others] = events[2].params.project.suites.splice(0);
	file.location = { file: 'desktop0.spec.ts', line: 0, column: 0 };
	file.entries.push(...others.flatMap((suite) => suite.entries));
	for (const [i, suite] of file.entries.entries())
		suite.location = { file: 'desktop0.spec.ts', line: 5 + 4 * i, column: 6 };
	events[2].params.project.suites.push(file);
	// Everything on retry 0 first: the failed leader, then the tests it put off.
	const callbacks = events.splice(4, events.length - 5);
	const attempts = callbacks.flatMap((begin, i) => (i % 2 ? [] : [[begin, callbacks[i + 1]]]));
	attempts.sort(([a], [b]) => a.params.result.retry - b.params.result.retry);
	events.splice(4, 0, ...attempts.flat());
	for (const [begin, end] of attempts.slice(1, others.length + 1)) {
		begin.params.result.workerIndex = -1;
		end.params.test.expectedStatus = set.lanes[0].tests.at(-1).expectedStatus;
	}
	const { testId, result } = events[4].params;
	const step = (method, data) => ({ method, params: { testId, resultId: result.id, step: data } });
	const error = { message: 'Error: Port 40957 is already in use' };
	const location = { file: 'desktop0.spec.ts', line: 2, column: 6 };
	const outer = { id: 'outer', title: 'Before Hooks', category: 'hook' };
	const hook = { id: 'hook', parentStepId: 'outer', title: 'beforeAll hook', category: 'hook' };
	events.splice(
		5,
		0,
		step('onStepBegin', outer),
		step('onStepBegin', { ...hook, location }),
		step('onStepEnd', { id: 'hook', error }),
		step('onStepEnd', { id: 'outer', error }),
	);
	edit(events);
	replaceArchive(root, 'desktop-1', zip(root, events));
	return () => verify(root, run, `${root}.expected.json`);
}
test('a failed beforeAll outside a serial group explains the tests it put off', () =>
	sandbox((cwd) => {
		const stats = setupEvidence(`${cwd}/${dir}`)();
		expect(stats).toMatchObject({ tests: 10, retries: 2 });
		expect(stats.runtimeSkips).toEqual([{ id: 'desktop3', reason: 'desktop layout unavailable' }]);
	}));
for (const [fault, change, message = 'no failed serial predecessor'] of [
	[
		'a setup that did not fail',
		(e) => {
			e[7].params.step.error = undefined;
		},
	],
	[
		'a failed beforeEach',
		(e) => {
			e[6].params.step.title = 'beforeEach hook';
		},
	],
	[
		'an ordinary step named like the hook',
		(e) => {
			e[6].params.step.category = 'test.step';
		},
	],
	[
		'a setup failure recorded for another attempt',
		(e) => {
			for (const { params } of e.slice(5, 9)) params.resultId = 'desktop0/1';
		},
	],
	[
		'a setup failure in a later attempt',
		(e) => {
			for (const { params } of e.slice(5, 9)) params.resultId = 'desktop0/1';
			e.splice(9, 0, ...e.splice(5, 4));
		},
	],
	[
		'a setup failure in a test that was expected to fail',
		(e) => {
			e[9].params.test.expectedStatus = 'failed';
			e[9].params.result.annotations = [{ type: 'fail' }];
		},
	],
	[
		'a hook inside the describe of the failed test only',
		(e) => {
			e[6].params.step.location.line = 6;
		},
	],
	[
		'a hook on the same line as that describe, after it',
		(e) => {
			Object.assign(e[6].params.step.location, { line: 5, column: 40 });
		},
	],
	[
		'a hook that cannot be placed in the spec file',
		(e) => {
			e[6].params.step.location.file = 'helpers/setup.ts';
		},
	],
	[
		'a hook without a location',
		(e) => {
			e[6].params.step.location = undefined;
		},
	],
	[
		'another instance of the file',
		(e) => {
			const { suites } = e[2].params.project;
			suites.push({ ...suites[0], entries: suites[0].entries.splice(1) });
		},
	],
	[
		'a put-off test declared before the failed one',
		(e) => {
			e[2].params.project.suites[0].entries.reverse();
		},
	],
	[
		'a put-off test recorded before the failure',
		(e) => {
			e.splice(4, 0, ...e.splice(10, 2));
		},
	],
	[
		'a put-off test that had a worker',
		(e) => {
			e[10].params.result.workerIndex = 0;
		},
		'serial deferral has worker',
	],
	[
		'a rewritten expectation',
		(e) => {
			e[11].params.test.expectedStatus = 'skipped';
		},
		'invalid serial deferral',
	],
	[
		'a missing retry of the put-off test',
		(e) => {
			e.splice(14, 2);
		},
		'missing start or retry',
	],
	[
		'a missing end of that retry',
		(e) => {
			e.splice(15, 1);
		},
		'missing end',
	],
])
	test(`failed setup archive rejects ${fault}`, () =>
		sandbox((cwd) => {
			expect(setupEvidence(`${cwd}/${dir}`, change)).toThrow(message);
		}));
test('one failed setup cannot put the same test off twice', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const { attempts } = set.lanes[0].passes[1].results[1];
		attempts.splice(1, 0, { ...attempts[0], retry: 1 });
		attempts[2].retry = 2;
		expect(
			setupEvidence(
				`${cwd}/${dir}`,
				(e) => {
					e[14].params.result.workerIndex = -1;
					e[15].params.test.expectedStatus = 'passed';
				},
				set,
			),
		).toThrow('desktop5 retry 1 no failed serial predecessor');
	}));
test('a test put off by a failed setup must still run', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const row = set.lanes[0].passes[1].results[1];
		row.attempts.pop();
		row.outcome = 'skipped';
		expect(setupEvidence(`${cwd}/${dir}`, undefined, set)).toThrow('unexplained runtime skip');
	}));
test('a put-off test cannot supply the failed setup for another one', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const pass = set.lanes[0].passes[1];
		const identity = { ...set.lanes[0].tests.at(-1), id: 'desktop6', titles: ['other', 'last'] };
		pass.assigned.push(identity.id);
		pass.results.push({ ...structuredClone(pass.results[1]), ...identity });
		for (const lane of set.lanes.slice(0, 5))
			Object.assign(lane, census([...lane.tests, identity]));
		// The real hook belongs to the describe that holds the first two tests.
		const real = (e) => {
			const { entries } = e[2].params.project.suites[0];
			entries[0].entries.push(...entries.splice(1, 1)[0].entries);
			e[6].params.step.location.line = 6;
		};
		const forged = (e) => {
			real(e);
			const steps = structuredClone(e.slice(5, 9));
			for (const { params } of steps) {
				Object.assign(params, { testId: 'desktop5', resultId: 'desktop5/0' });
				if (params.step.location) params.step.location.line = 2;
			}
			e.splice(11, 0, ...steps);
		};
		for (const [name, change] of Object.entries({ real, forged }))
			expect(setupEvidence(`${cwd}/${name}`, change, structuredClone(set))).toThrow(
				'desktop6 retry 0 no failed serial predecessor',
			);
	}));
test('a failed setup in another repeat explains nothing', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		set.lanes[0].passes[1].results[1].repeatEachIndex = 1;
		for (const lane of set.lanes.slice(0, 5)) {
			lane.tests.at(-1).repeatEachIndex = 1;
			lane.censusDigest = hash(JSON.stringify(lane.tests));
		}
		expect(setupEvidence(`${cwd}/${dir}`, undefined, set)).toThrow('no failed serial predecessor');
	}));
test('a failed setup puts a static skip off too, but never one that had a worker', () =>
	sandbox((cwd) => {
		const set = serialFixture();
		const row = set.lanes[0].passes[1].results[1];
		row.expectedStatus = 'skipped';
		row.outcome = 'skipped';
		row.attempts[1].status = 'skipped';
		for (const lane of set.lanes.slice(0, 5)) {
			lane.tests.at(-1).expectedStatus = 'skipped';
			lane.censusDigest = hash(JSON.stringify(lane.tests));
		}
		const accepted = setupEvidence(`${cwd}/put-off`, undefined, structuredClone(set));
		expect(accepted().staticSkips.toSorted()).toEqual(['desktop2', 'desktop5', 'mobile2']);
		for (const [name, change] of [
			['worker', (e) => Object.assign(e[10].params.result, { workerIndex: 0 })],
			['no-failure', (e) => Object.assign(e[7].params.step, { error: undefined })],
		])
			expect(setupEvidence(`${cwd}/${name}`, change, structuredClone(set))).toThrow(
				'skipped retry outside failed serial group',
			);
	}));
test('reasoned skip cannot create a retry without a serial failure', () =>
	sandbox((cwd) => {
		const set = fixture();
		const row = set.lanes[3].passes[0].results[0];
		row.attempts.push({ ...row.attempts[0], retry: 1 });
		replay(set);
		materialize(`${cwd}/${dir}`, set);
		expect(() => verify(`${cwd}/${dir}`, run, `${cwd}/${dir}.expected.json`)).toThrow(
			'skipped retry outside failed serial group',
		);
	}));
test('ZIP preserves anonymous suites, nested identities, auxiliary events and fixme reasons', () =>
	sandbox((cwd) => {
		const root = `${cwd}/${dir}`;
		const set = fixture();
		materialize(root, set);
		const events = blobEvents('desktop', set.lanes[3].passes[0].results);
		const suite = events[2].params.project.suites[0];
		suite.entries = [{ title: '', entries: suite.entries }];
		events[5].params.result.annotations[0].type = 'fixme';
		events.splice(
			5,
			0,
			...['onStepBegin', 'onStepEnd', 'onAttach', 'onStdIO'].map((method) => ({ method })),
		);
		replaceArchive(root, 'desktop-4', zip(root, events));
		expect(verify(root, run, `${root}.expected.json`).runtimeSkips).toEqual([
			{ id: 'desktop3', reason: 'desktop layout unavailable' },
		]);
	}));
for (const [label, edit, message] of [
	[
		'all filename-only archives',
		(root, set) => {
			for (const lane of set.lanes) {
				const id = `${lane.project}-${lane.shard}`;
				for (const pass of lane.passes) {
					const name = `${id}-${pass.name}.zip`;
					writeFileSync(`${root}/${id}/${name}`, name);
					pass.blobDigest = hash(name);
				}
				writeFileSync(`${root}/${id}/lane.json`, JSON.stringify(lane));
			}
		},
		'fake or corrupt blob ZIP',
	],
	[
		'truncated ZIP',
		(root) =>
			replaceArchive(
				root,
				'desktop-1',
				readFileSync(`${root}/desktop-1/desktop-1-remainder.zip`).subarray(0, -30),
			),
		'fake or corrupt blob ZIP',
	],
	[
		'ZIP missing stream',
		(root) => {
			const other = spawnSync('zip', ['-q', '-', 'merged.json'], {
				cwd: root,
				env: process.env,
				timeout: 5000,
			});
			expect(other.status).toBe(0);
			replaceArchive(root, 'desktop-1', other.stdout);
		},
		'missing blob report.jsonl',
	],
	[
		'runtime skip rewritten',
		(root, set) => {
			set.lanes[3].passes[0].results = [result(set.lanes[3].tests[3])];
			replay(set);
			writeFileSync(`${root}/desktop-4/lane.json`, JSON.stringify(set.lanes[3]));
			writeFileSync(`${root}/merged.json`, JSON.stringify(set.merged));
		},
		'status mismatch',
	],
	[
		'scheduled skip added',
		(root, set) => {
			const row = set.lanes[4].passes[0].results[0];
			row.outcome = 'skipped';
			Object.assign(row.attempts[0], { status: 'skipped', reason: 'new' });
			replay(set);
			writeFileSync(`${root}/desktop-5/lane.json`, JSON.stringify(set.lanes[4]));
			writeFileSync(`${root}/merged.json`, JSON.stringify(set.merged));
		},
		'status mismatch',
	],
])
	test(`archive CLI rejects ${label}`, () =>
		sandbox((cwd) => {
			const root = `${cwd}/${dir}`;
			const set = fixture();
			materialize(root, set);
			edit(root, set);
			const out = invoke(cwd, verifyArgs);
			expect(out.status).toBe(1);
			expect(out.stderr).toContain(message);
			expect(out.stdout).toBe('');
		}));
for (const [label, mutate, message] of [
	[
		'stale independent run',
		(input) => {
			input.desktop.run.runId = '456';
		},
		'independent desktop run.runId',
	],
	[
		'bad accessibility digest',
		(input) => {
			input.a11y.censusDigest = 'bad';
		},
		'independent a11y census digest',
	],
	[
		'invalid mobile version',
		(input) => {
			input.mobile.version = 0;
		},
		'independent mobile census header',
	],
	[
		'extra plan',
		(input) => {
			input.plans.extra = {};
		},
		'planned lane set',
	],
	[
		'changed assignment',
		(input) => {
			input.plans['desktop-1'].passes[1].assigned = ['desktop4'];
		},
		'desktop-1 planned partitions',
	],
	[
		'rehashed omission',
		(input) => {
			const tests = input.desktop.tests.slice(1);
			Object.assign(input.desktop, census(tests));
		},
		'desktop-1 census identities',
	],
])
	test(`external anchor rejects ${label}`, () =>
		sandbox((cwd) => {
			const input = expectedInput(fixture());
			mutate(input);
			materialize(`${cwd}/${dir}`, fixture(), input);
			const out = invoke(cwd, verifyArgs);
			expect(out.status).toBe(1);
			expect(out.stderr).toContain(message);
		}));
for (const [label, mutate, message] of [
	[
		'mixed mode',
		(lanes) => {
			lanes[5].passes[0].name = 'priority';
		},
		'inconsistent plan digest or native mode',
	],
	[
		'different digest',
		(lanes) => {
			lanes[3].planDigest = hash('other');
		},
		'inconsistent plan digest or native mode',
	],
	[
		'plan omits identity',
		(lanes) => {
			for (const lane of lanes.slice(0, 5))
				Object.assign(lane, census([...lane.tests, receipt('desktop', 'new')]));
		},
		'unassigned desktop tests',
	],
	[
		'empty pass',
		(lanes) =>
			lanes[1].passes.unshift({ name: 'priority', status: 'passed', assigned: [], results: [] }),
		'empty or invalid list',
	],
	[
		'unknown pass',
		(lanes) => {
			lanes[2].passes[0].name = 'other';
		},
		'invalid partitions',
	],
])
	test(`matching plan cannot conceal ${label}`, () =>
		sandbox((cwd) => {
			const set = fixture();
			mutate(set.lanes);
			materialize(`${cwd}/${dir}`, set, expectedInput(set));
			expect(() => verify(`${cwd}/${dir}`, run, `${cwd}/${dir}.expected.json`)).toThrow(message);
		}));
for (const [fault, edit, diagnosis, lane = 0] of [
	...[
		[-1, 'invalid retry limit'],
		[1.5, 'invalid retry limit'],
		[0, 'extra retries'],
	].map(([limit, message]) => [
		`retry limit ${limit}`,
		(events) => {
			let entry = events[2].params.project.suites[0];
			while (entry.entries) entry = entry.entries[0];
			entry.retries = limit;
		},
		message,
	]),
	[
		'overlapping retry',
		(events) => {
			[events[5], events[6]] = [events[6], events[5]];
		},
		'overlapping retries',
	],
	[
		'extra event identity',
		(e) => {
			e[4].params.testId = 'extra';
		},
		'extra identity',
	],
	[
		'missing annotations',
		(e) => {
			e[5].params.result.annotations = undefined;
		},
		'skip reason mismatch',
		3,
	],
	[
		'missing skip type',
		(e) => {
			e[5].params.result.annotations[0].type = 'other';
		},
		'skip reason mismatch',
		3,
	],
	[
		'mismatched result ID',
		(e) => {
			e[5].params.result.id = 'other';
		},
		'missing start or wrong identity',
	],
	[
		'second end',
		(e) => {
			e.splice(6, 0, e[5]);
		},
		'missing start or wrong identity',
	],
	[
		'changed repeat',
		(e) => {
			e[2].params.project.suites[0].entries[0].entries[0].repeatEachIndex = 1;
		},
		'blob identities',
	],
	['fake ZIP', () => Buffer.from('desktop-1-remainder.zip'), 'fake or corrupt blob ZIP'],
	[
		'truncated ZIP',
		(events, root) => zip(root, events).subarray(0, -30),
		'fake or corrupt blob ZIP',
	],
	[
		'invalid header',
		(events) => {
			events[0].method = 'other';
		},
		'Playwright blob header',
	],
	[
		'wrong format',
		(events) => {
			events[0].params.version = 1;
		},
		'blob version',
	],
	[
		'no terminal event',
		(events) => {
			events.at(-1).method = 'other';
		},
		'missing onEnd',
	],
	[
		'failed run',
		(events) => {
			events.at(-1).params.result.status = 'failed';
		},
		'blob status',
	],
	[
		'wrong project',
		(events) => {
			events[2].params.project.name = 'mobile';
		},
		'blob identities',
	],
	[
		'wrong nested title',
		(events) => {
			events[2].params.project.suites[0].entries[0].title = 'other';
		},
		'blob identities',
	],
	[
		'wrong file',
		(events) => {
			events[2].params.project.suites[0].entries[0].entries[0].location.file = 'other.spec.ts';
		},
		'blob identities',
	],
	[
		'missing result ID',
		(events) => {
			events[4].params.result.id = '';
			events[5].params.result.id = '';
		},
		'duplicate or missing result ID',
	],
	[
		'duplicate result ID',
		(events) => {
			events[6].params.result.id = events[4].params.result.id;
			events[7].params.result.id = events[4].params.result.id;
		},
		'duplicate or missing result ID',
	],
	[
		'unknown event',
		(events) => {
			events[5].method = 'onError';
		},
		'unexpected blob event',
	],
	[
		'missing start',
		(events) => {
			events.splice(4, 1);
		},
		'missing start or wrong identity',
	],
	[
		'wrong end identity',
		(events) => {
			events[5].params.test.testId = 'other';
		},
		'missing start or wrong identity',
	],
	[
		'missing end',
		(events) => {
			events.splice(7, 1);
		},
		'missing end',
	],
	[
		'dropped retry',
		(events) => {
			events.splice(6, 2);
		},
		'missing start or retry',
	],
	[
		'bad retry',
		(events) => {
			events[6].params.result.retry = 2;
		},
		'retry mismatch',
	],
	[
		'extra attempt',
		(events) => {
			const [begin, end] = structuredClone(events.slice(6, 8));
			begin.params.result.id = 'another';
			end.params.result.id = 'another';
			begin.params.result.retry = 2;
			events.splice(8, 0, begin, end);
		},
		'extra attempt',
	],
	[
		'status rewrite',
		(events) => {
			events[5].params.result.status = 'passed';
		},
		'status mismatch',
	],
	[
		'expected status rewrite',
		(events) => {
			events[5].params.test.expectedStatus = 'failed';
		},
		'expectation mismatch',
	],
	[
		'skip reason rewrite',
		(events) => {
			events[5].params.result.annotations[0].description = 'other';
		},
		'skip reason mismatch',
		3,
	],
	[
		'skip without worker',
		(events) => {
			events[4].params.result.workerIndex = -1;
		},
		'runtime skip without worker',
		3,
	],
	[
		'skip fractional worker',
		(events) => {
			events[4].params.result.workerIndex = 0.5;
		},
		'runtime skip without worker',
		3,
	],
	[
		'skip expectation rewrite',
		(events) => {
			events[5].params.test.expectedStatus = 'passed';
		},
		'runtime skip status mismatch',
		3,
	],
])
	test(`ZIP proof rejects ${fault} with matching digest`, () =>
		sandbox((cwd) => {
			const root = `${cwd}/${dir}`;
			const set = fixture();
			materialize(root, set);
			const events = blobEvents('desktop', set.lanes[lane].passes.at(-1).results);
			const bytes = edit(events, root) ?? zip(root, events);
			replaceArchive(root, `desktop-${lane + 1}`, bytes);
			expect(() => verify(root, run, `${root}.expected.json`)).toThrow(diagnosis);
		}));

for (const [fault, change, message] of [
	[
		'no fail annotation',
		(p) => {
			p.result.annotations = [];
		},
		'expectation mismatch',
	],
	[
		'unrelated annotation',
		(p) => {
			p.result.annotations = [{ type: 'issue' }];
		},
		'expectation mismatch',
	],
	[
		'missing expectation',
		(p) => {
			p.test.expectedStatus = undefined;
		},
		'expectation mismatch',
	],
	[
		'ordinary expectation',
		(p) => {
			p.test.expectedStatus = 'passed';
		},
		'status mismatch desktop4',
	],
	[
		'unexpected pass',
		(p) => {
			p.result.status = 'passed';
		},
		'status mismatch desktop4',
	],
]) {
	test(`runtime evidence rejects ${fault}`, () =>
		sandbox((cwd) => {
			const set = fixture();
			const row = set.lanes[4].passes[0].results[0];
			row.attempts[0].status = fault === 'unexpected pass' ? 'passed' : 'failed';
			replay(set);
			const root = `${cwd}/${dir}`;
			materialize(root, set);
			const events = blobEvents('desktop', [row]);
			const end = events[5].params;
			end.test.expectedStatus = 'failed';
			end.result.annotations = [{ type: 'fail' }];
			change(end);
			replaceArchive(root, 'desktop-5', zip(root, events));
			expect(() => verify(root, run, `${root}.expected.json`)).toThrow(message);
		}));
}
test(
	'qualification detects introduced worker skips before a later pass in both projects',
	() =>
		sandbox((controlDir) =>
			sandbox((candidateDir) => {
				const native = runMatrix('control', controlDir);
				const scheduled = runMatrix('injected', candidateDir);
				expect(readFileSync(`${controlDir}/apps/frontend/tests/e2e/5.spec.ts`)).toEqual(
					readFileSync(`${candidateDir}/apps/frontend/tests/e2e/5.spec.ts`),
				);
				expect(() => compareSkips(scheduled, native)).toThrow('native skip control');
			}),
		),
	900000,
);
for (const [mode, label] of [
	['issue-native', 'runtime issue native preserves both annotated failures'],
	['issue-grouped', 'runtime issue grouped preserves both annotated failures'],
	[
		'modifiers-native',
		'runtime modifiers native use worker expectations and preserve static skips',
	],
	[
		'modifiers-grouped',
		'runtime modifiers grouped use worker expectations and preserve static skips',
	],
	[
		'parameterized',
		'parameterized serial groups cannot borrow a predecessor from the same source location',
	],
	['conditional', 'native passed then reasoned skip retains the Playwright flaky outcome'],
	['siblings', 'repeat-each same-location sibling cannot inherit another group failure'],
	[
		'planned',
		'real CLI binds nine genuine Playwright archives to independent discovery despite coordinated omissions',
	],
	[
		'native',
		'native serial retries preserve 21 identities, 27 attempts and a fresh omission fails',
	],
	[
		'repeat',
		'repeated real nested cases retain unique files, projects, static and runtime modifiers',
	],
	['setup', 'real beforeAll failures put tests off outside serial groups and pass on retry'],
])
	test(label, () => sandbox((cwd) => runMatrix(mode, cwd)), 720000);

function modifierCases(hook) {
	return [
		['fail', 'test.fail()'],
		['conditional', `test.fail(true,'conditional issue')`],
		['skip', `test.skip(true,'not available')`],
		['fixme', 'test.fixme()'],
		['inactive', 'test.fail(false);test.skip(false);test.fixme(false)'],
		[
			'metadata',
			`test.slow();test.setTimeout(15000);test.info().annotations.push({type:'issue',description:'added at runtime'})`,
		],
	]
		.map(([name, code]) => {
			const action = ['fail', 'conditional'].includes(name) ? `throw Error('known')` : '';
			const setup = hook === 'body' ? '' : `test.${hook}(()=>{${code}});`;
			return `test.describe('${hook} ${name}',()=>{${setup}test('${name}',{tag:'@case'},()=>{${hook === 'body' ? code : ''};${action}})})`;
		})
		.join(';');
}
function runMatrix(mode, cwd) {
	tiny(cwd);
	const modifiers = mode.startsWith('modifiers-');
	const native = ['native', 'conditional', 'control'].includes(mode) || mode.endsWith('-native');
	const frontend = resolve(cwd, 'apps/frontend');
	const root = resolve(cwd, dir);
	const specs = `${frontend}/tests/e2e`;
	rmSync(`${specs}/demo.spec.ts`);
	const bodies = [
		`test('retry',({},info)=>{if(!info.retry)throw Error('first')})`,
		`test.fail('known',()=>{throw Error('expected')})`,
		`test.skip('static',()=>{})`,
		`test('runtime',()=>test.skip(true,'unavailable'))`,
		`test('ordinary',()=>{})`,
		`test.describe('outer',()=>test.describe('inner',()=>test('omittable',()=>{})))`,
	];
	if (mode === 'native') {
		bodies[4] = `test.describe('serial pair',()=>{
					test.describe.configure({mode:'serial'});
					test('first',({},info)=>{if(!info.retry)throw Error('first attempt')});
					test('second',()=>{});
				})`;
		bodies[5] += `;for(const n of [7,8,9])test('extra '+n,()=>{})`;
	}
	if (mode.startsWith('issue-')) {
		bodies[4] = `test('issue',()=>{test.fail(true,'known issue');throw Error('known')})`;
		if (native) {
			bodies[4] += `;test('follower',()=>{})`;
			bodies[5] += `;for(const n of [7,8,9])test('extra '+n,()=>{})`;
		}
	}
	if (modifiers) {
		writeFileSync(
			`${frontend}/playwright.config.ts`,
			`export default {fullyParallel:true,testDir:'tests/e2e',projects:[{name:'desktop',retries:1},{name:'mobile',retries:2}]}`,
		);
		bodies.splice(
			0,
			6,
			...['body', 'beforeEach', 'beforeAll'].map(modifierCases),
			`test.describe('override',()=>{test.describe.configure({retries:3});test('override',({},i)=>{if(i.retry<3)throw Error('retry')})});
			test('project',({},i)=>{if(i.retry<i.project.retries)throw Error('retry')})`,
			`test('unexpected',()=>{test.fail();if(process.env.FAULT!=='pass')throw Error('known')});
			test.fail('declared',()=>{throw Error('known')});
			test.fail('conditional skip',()=>test.skip(true,'declared but unavailable'))`,
			`if(process.env.FAULT==='run') test('static',()=>{});else test.skip('static',()=>{});
			test.fixme('static fixme',()=>{});
			test('changes on retry',({},i)=>{if(i.retry)test.fail();throw Error('known')})`,
		);
	}
	if (mode === 'parameterized') {
		bodies.fill(`test('basic',()=>{})`);
		bodies[5] = `for(const name of ['alpha','beta'])test.describe.serial(name,()=>{test('leader',({},i)=>{if(i.retry===0)throw Error('real failure')});test('tail',()=>{})})`;
	}
	if (mode === 'siblings') {
		writeFileSync(
			`${frontend}/playwright.config.ts`,
			`export default {testDir:'tests/e2e',repeatEach:2,projects:[{name:'desktop'},{name:'mobile'}]}`,
		);
		bodies[0] = `test('timeout retry',async({},i)=>{if(!i.retry){test.setTimeout(250);await new Promise(()=>{})}})`;
		bodies[4] = `test.describe.serial('phase',()=>{
			test('leader',({},i)=>{if(!i.retry)throw Error('real failure')});
			test.describe('inner',()=>{test('tail',()=>{});test.fixme('static',()=>{});test('runtime',()=>test.fixme(true,'known'))});
		})`;
		bodies[5] = `for(const name of ['alpha','beta'])test.describe.serial(name,()=>{test('leader',({},i)=>{if(name==='alpha'&&!i.retry)throw Error('failure')});test('tail',()=>{})});for(let n=0;n<8;n++)test('extra '+n,()=>{})`;
	}
	if (['conditional', 'control', 'injected'].includes(mode)) {
		const condition =
			mode === 'conditional'
				? `i.retry>0,'already completed'`
				: `i.retry===0&&process.env.INJECT_SKIP==='yes','introduced'`;
		bodies[4] = `test.describe.serial('phase',()=>{test('conditional',({},i)=>test.skip(${condition}));test('retry',({},i)=>{if(!i.retry)throw Error('first')})})`;
		bodies[5] += `;for(const n of [7,8,9])test('extra '+n,()=>{})`;
	}
	if (mode === 'repeat') {
		writeFileSync(
			`${frontend}/playwright.config.ts`,
			`export default {testDir:'tests/e2e',repeatEach:2,projects:[{name:'desktop'},{name:'mobile'}]}`,
		);
		bodies[0] = `test('same',()=>{})`;
		bodies[1] = `test('same',()=>{})`;
		bodies[4] = `test.describe.serial('repeat serial',()=>{
					test('early',()=>{});
					test.skip('static skip',()=>{});
					test('runtime skip',()=>test.skip(true,'condition'));
					test('fails twice',({},i)=>{if(i.retry<2)throw Error('retry')});
					test('second',()=>{});
					test.fail('known',()=>{throw Error('expected')});
					test.fixme('static fixme',()=>{});
					test('runtime fixme',()=>test.fixme(true,'known'));
				})`;
		bodies[5] += `;test.describe('changing predecessor',()=>{
						test.describe.configure({mode:'serial'});
						test('early',({},i)=>{if(i.retry===1)throw Error('second')});
						test.fail('known',()=>{throw Error('known')});
						test('runtime',()=>test.skip(true,'condition'));
						test('late',({},i)=>{if(!i.retry)throw Error('first')});
					})`;
	}
	if (mode === 'setup') {
		const hook = `test.beforeAll(({},i)=>{if(!i.retry)throw Error('setup')})`;
		bodies[0] = `test('outside',()=>{});test.describe('group',()=>{${hook};test('one',()=>{});test('two',()=>{})})`;
		bodies[4] = `test.describe.configure({mode:'default'});${hook};test.describe('first',()=>test('leader',()=>{}));
			test.describe('second',()=>{
				test('tail',()=>{});
				test.skip('static tail',()=>{});
				test('runtime tail',()=>test.skip(true,'condition'));
				test.fail('known tail',()=>{throw Error('known')});
			});
			${hook}`;
		// The hook times out on the leader's retry, before the first run of late.
		bodies[5] = `test.describe.configure({mode:'default'});
			test.beforeAll(async({},i)=>{if(i.title==='early'&&i.retry===1){test.setTimeout(250);await new Promise(()=>{})}});
			test('early',({},i)=>{if(!i.retry)throw Error('first')});
			test('late',()=>{})`;
	}
	for (const [i, body] of bodies.entries())
		writeFileSync(`${specs}/${i + 1}.spec.ts`, `import {test} from '@playwright/test';${body};`);
	const lists = {};
	for (const scope of ['desktop', 'mobile', 'a11y']) {
		const child = invoke(cwd, ['list', scope, scope]);
		expect(child.status, child.stderr).toBe(0);
		lists[scope] = load(`${cwd}/${scope}`);
	}
	const plans = {};
	const nativeArgs = {};
	for (const [project, groups] of [
		['desktop', [[1, 6], [2], [3], [4], [5]]],
		['mobile', [[1, 6], [2, 4, 5], [3]]],
	]) {
		for (const [index, files] of groups.entries()) {
			const passes = [
				{
					name: 'remainder',
					assigned: lists[project].tests
						.filter((t) => files.some((n) => t.file.endsWith(`/${n}.spec.ts`)))
						.map((t) => t.id),
				},
			];
			if (native) {
				const id = `${project}-${index + 1}`;
				const args = [
					'--grep-invert',
					'@gallery',
					'--grep-invert',
					'@visual|@a11y|@gallery|@premigration-upgrade',
					`--project=${project}`,
					`--shard=${index + 1}/${groups.length}`,
				];
				nativeArgs[id] = args;
				const path = `${frontend}/${id}.json`;
				const listed = spawnSync(
					'node',
					['node_modules/@playwright/test/cli.js', 'test', ...args, '--list', `--reporter=${cli}`],
					{
						cwd: frontend,
						env: { ...env, CERAUI_LIST_FILE: path },
						timeout: 30000,
						killSignal: 'SIGKILL',
						encoding: 'utf8',
					},
				);
				expect(listed.status, listed.stderr).toBe(0);
				passes[0] = { name: 'native', assigned: load(path).map((t) => t.id) };
			}
			if (project === 'desktop' && !index)
				passes.unshift({ name: 'a11y', assigned: lists.a11y.tests.map((t) => t.id) });
			plans[`${project}-${index + 1}`] = { planDigest: hash(project), passes };
		}
	}
	mkdirSync(root, { recursive: true });
	writeReceipt(`${root}.expected.json`, { ...lists, plans });
	const reporter = `${frontend}/record.mjs`;
	writeFileSync(
		reporter,
		`
		import {identity,writeReceipt} from ${JSON.stringify(cli)};
		export default class {
			onBegin(_,suite){this.rows=new Map(suite.allTests().map(t=>[t,{...identity(t,${JSON.stringify(resolve(cwd))}),attempts:[]}]))}
			onTestBegin(t,r){this.rows.get(t).attempts.push({retry:r.retry,started:true})}
			onTestEnd(t,r){const row=this.rows.get(t);row.outcome=t.outcome();
				const runtime=r.status==='skipped'&&row.expectedStatus!=='skipped';
				Object.assign(row.attempts.at(-1),{ended:true,status:r.status,reason:runtime?r.annotations.find(a=>['skip','fixme'].includes(a.type))?.description??null:null})}
			onEnd(r){writeReceipt(process.env.OUT,{version:1,run:${JSON.stringify(lists.desktop.run)},status:r.status,results:[...this.rows.values()]})}
		}`,
	);
	const pool = `${frontend}/pool`;
	mkdirSync(pool);
	function playwright(args, out, blob, fault) {
		const child = spawnSync('node', ['node_modules/@playwright/test/cli.js', ...args], {
			cwd: frontend,
			env: {
				...env,
				INJECT_SKIP: mode === 'injected' ? 'yes' : 'no',
				FAULT: fault,
				OUT: out,
				PLAYWRIGHT_BLOB_OUTPUT_FILE: blob,
			},
			timeout: 30000,
			killSignal: 'SIGKILL',
			encoding: 'utf8',
		});
		expect(child.status, child.stderr + child.stdout).toBe(fault === 'pass' ? 1 : 0);
		return load(out);
	}
	function execute(id, part, fault) {
		const [project] = id.split('-');
		const scope = part.name === 'a11y' ? 'a11y' : project;
		const files = lists[scope].tests
			.filter((t) => part.assigned.includes(t.id))
			.map((t) => t.file.split('/').at(-1));
		const name = `${id}-${part.name}.zip`;
		const blob = `${root}/${id}/${name}`;
		const report = playwright(
			[
				'test',
				...(part.name === 'native'
					? nativeArgs[id]
					: [...new Set(files), `--project=${project}`, '--grep-invert', '@gallery']),
				'--workers=1',
				...(modifiers ? [] : ['--retries=2']),
				`--reporter=blob,${reporter}`,
			],
			`${frontend}/${name}.${files.length}${fault ?? ''}.json`,
			blob,
			fault,
		);
		writeFileSync(`${pool}/${name}`, readFileSync(blob));
		return {
			...part,
			status: report.status,
			results: report.results,
			blobDigest: blobDigest(blob),
		};
	}
	for (const [id, plan] of Object.entries(plans)) {
		mkdirSync(`${root}/${id}`, { recursive: true });
		const [project, n] = id.split('-');
		writeReceipt(`${root}/${id}/lane.json`, {
			...lists[project],
			shard: Number(n),
			planDigest: plan.planDigest,
			a11y: id === 'desktop-1' ? lists.a11y : undefined,
			passes: plan.passes.map((p) => execute(id, p)),
		});
	}
	function merge(count, group = '') {
		const merged = playwright(
			['merge-reports', `--reporter=${reporter}`, pool],
			`${frontend}/merge${count}${group}.json`,
		);
		expect(merged.results).toHaveLength(count);
		writeFileSync(`${root}/merged.json`, JSON.stringify(merged));
	}
	function reject(message) {
		const out = invoke(cwd, verifyArgs);
		expect(out.status).toBe(1);
		expect(out.stderr).toContain(message);
		expect(out.stderr).toContain('Re-run all jobs');
		expect(out.stdout).toBe('');
	}
	if (modifiers) {
		const count = 53;
		merge(count);
		const rows = load(`${root}/merged.json`).results;
		const expected = [];
		for (const project of ['desktop', 'mobile']) {
			const cases = rows.filter((t) => t.project === project);
			for (const hook of ['body', 'beforeEach', 'beforeAll']) {
				for (const name of ['fail', 'conditional', 'skip', 'fixme', 'inactive', 'metadata']) {
					const row = cases.find((t) => t.titles[0] === `${hook} ${name}`);
					const status =
						{ fail: 'failed', conditional: 'failed', skip: 'skipped', fixme: 'skipped' }[name] ??
						'passed';
					expect(row.attempts.map((a) => a.status)).toEqual([status]);
					expect(row.outcome).toBe(status === 'skipped' ? 'skipped' : 'expected');
					if (status === 'failed') expected.push(row.id);
				}
			}
			const find = (name) => cases.find((t) => t.titles.at(-1) === name);
			expect(find('project').attempts).toHaveLength(project === 'desktop' ? 2 : 3);
			expect(find('override').attempts).toHaveLength(4);
			expect(find('changes on retry').attempts.map((a) => a.status)).toEqual(['failed', 'failed']);
			for (const name of ['unexpected', 'declared', 'changes on retry'])
				expected.push(find(name).id);
		}
		const originalMerge = readFileSync(`${root}/merged.json`);
		for (const [fault, title] of [
			['pass', 'unexpected'],
			['run', 'static'],
		]) {
			const issue = rows.find((t) => t.project === 'desktop' && t.titles.at(-1) === title);
			const id = Object.keys(plans).find(
				(id) => id.startsWith('desktop-') && plans[id].passes.at(-1).assigned.includes(issue.id),
			);
			const file = `${root}/${id}/lane.json`;
			const lane = load(file);
			const pass = lane.passes.at(-1);
			const name = `${id}-${pass.name}.zip`;
			const original = readFileSync(`${pool}/${name}`);
			const changed = execute(id, plans[id].passes.at(-1), fault);
			const row = changed.results.find((t) => t.id === issue.id);
			expect(row.outcome).toBe(fault === 'pass' ? 'unexpected' : 'expected');
			expect(row.attempts.at(-1).status).toBe('passed');
			merge(count, fault);
			writeFileSync(
				file,
				JSON.stringify({ ...lane, passes: [...lane.passes.slice(0, -1), changed] }),
			);
			reject(fault === 'pass' ? `${name} pass status mismatch` : `identity ${issue.id}`);
			writeFileSync(file, JSON.stringify(lane));
			writeFileSync(`${pool}/${name}`, original);
			writeFileSync(`${root}/${id}/${name}`, original);
		}
		writeFileSync(`${root}/merged.json`, originalMerge);
		const green = invoke(cwd, verifyArgs);
		expect(green.status, green.stderr).toBe(0);
		const stats = JSON.parse(green.stdout);
		expect(stats.expectedFailures.sort()).toEqual(expected.sort());
		expect(stats.staticSkips).toHaveLength(4);
		expect(stats.runtimeSkips).toHaveLength(14);
		expect(stats.runtimeSkips.filter((s) => s.reason === null)).toHaveLength(6);
		expect(stats.retries).toBe(11);
		return;
	}
	if (mode.startsWith('issue-')) {
		const total = native ? 21 : 13;
		merge(total);
		const rows = load(`${root}/merged.json`).results;
		const issues = rows.filter((t) => t.titles.at(-1) === 'issue');
		expect(issues.map((t) => t.project).sort()).toEqual(['desktop', 'mobile']);
		for (const row of issues) {
			expect(row.expectedStatus).toBe('passed');
			expect(row.outcome).toBe('expected');
			expect(row.attempts.map((a) => a.status)).toEqual(['failed']);
		}
		const green = invoke(cwd, verifyArgs);
		expect(green.status, green.stderr).toBe(0);
		const stats = JSON.parse(green.stdout);
		expect(stats).toMatchObject({ tests: total, retries: 2 });
		expect(stats.expectedFailures.sort()).toEqual(
			rows
				.filter((t) => ['issue', 'known'].includes(t.titles.at(-1)))
				.map((t) => t.id)
				.sort(),
		);
		return;
	}
	if (mode === 'parameterized' || mode === 'siblings') {
		const sibling = mode === 'siblings';
		const total = sibling ? 82 : 19;
		merge(total);
		const green = invoke(cwd, verifyArgs);
		expect(green.status, green.stderr).toBe(0);
		expect(JSON.parse(green.stdout)).toMatchObject({ tests: total, retries: sibling ? 28 : 8 });
		const rows = load(`${root}/merged.json`).results;
		expect(rows.filter((t) => t.outcome === 'flaky')).toHaveLength(sibling ? 12 : 4);
		expect(rows.flatMap((t) => t.attempts)).toHaveLength(sibling ? 110 : 27);
		if (sibling) expect(rows.filter((t) => t.attempts[0].status === 'timedOut')).toHaveLength(4);
		const path = `${root}/desktop-1/lane.json`;
		const lane = load(path);
		const target = lane.passes[1].results.find(
			(t) => !t.repeatEachIndex && t.titles.join('/') === (sibling ? 'beta/tail' : 'beta/leader'),
		);
		const archive = `${pool}/desktop-1-remainder.zip`;
		const stream = spawnSync('unzip', ['-p', archive, 'report.jsonl'], {
			env: process.env,
			timeout: 5000,
			encoding: 'utf8',
		});
		expect(stream.status).toBe(0);
		const events = stream.stdout
			.trimEnd()
			.split('\n')
			.map((line) => JSON.parse(line));
		const [alpha, beta] = events[2].params.project.suites.find(
			(s) => s.title === '6.spec.ts',
		).entries;
		expect(alpha.location).toEqual(beta.location);
		const begin = events.find((e) => e.method === 'onTestBegin' && e.params.testId === target.id);
		const end = events.find((e) => e.method === 'onTestEnd' && e.params.test.testId === target.id);
		if (sibling) {
			expect(end.params.result.status).toBe('passed');
			const [start, finish] = structuredClone([begin, end]);
			start.params.result.id = 'injected';
			finish.params.result.id = 'injected';
			start.params.result.workerIndex = -1;
			finish.params.result.status = 'skipped';
			events.splice(events.indexOf(begin), 0, start, finish);
			begin.params.result.retry = 1;
			target.attempts[0].retry = 1;
			target.attempts.unshift({
				retry: 0,
				status: 'skipped',
				reason: null,
				started: true,
				ended: true,
			});
		} else {
			expect(end.params.result.status).toBe('failed');
			begin.params.result.workerIndex = -1;
			Object.assign(end.params.result, { status: 'skipped', errors: [] });
			target.attempts[0].status = 'skipped';
			target.outcome = 'expected';
		}
		writeFileSync(path, JSON.stringify(lane));
		for (const variant of ['shared', 'different']) {
			if (variant === 'different')
				for (const test of beta.entries)
					test.annotations.find((a) => a.type === 'serial').location.column++;
			const bytes = zip(root, events);
			replaceArchive(root, 'desktop-1', bytes);
			writeFileSync(archive, bytes);
			merge(total, variant);
			const replayed = load(`${root}/merged.json`);
			expect(replayed.status).toBe('passed');
			expect(replayed.results.find((t) => t.id === target.id)).toEqual(target);
			reject('no failed serial predecessor');
		}
		return;
	}
	if (['conditional', 'control', 'injected'].includes(mode)) {
		merge(21);
		const rows = load(`${root}/merged.json`).results;
		expect(rows.flatMap((r) => r.attempts)).toHaveLength(27);
		const cases = rows.filter((r) => r.titles.at(-1) === 'conditional');
		expect(cases).toHaveLength(2);
		for (const row of cases) {
			expect(row.attempts.map((a) => [a.status, a.reason])).toEqual(
				{
					control: [
						['passed', null],
						['passed', null],
					],
					injected: [
						['skipped', 'introduced'],
						['passed', null],
					],
					conditional: [
						['passed', null],
						['skipped', 'already completed'],
					],
				}[mode],
			);
			expect(row.outcome).toBe(mode === 'conditional' ? 'flaky' : 'expected');
		}
		const green = invoke(cwd, verifyArgs);
		expect(green.status, green.stderr).toBe(0);
		expect(JSON.parse(green.stdout)).toMatchObject({ tests: 21, retries: 6 });
		return { dir: root, run: lists.desktop.run, expected: `${root}.expected.json` };
	}
	if (mode === 'setup') {
		merge(27);
		const rows = load(`${root}/merged.json`).results;
		for (const [title, statuses, outcome] of [
			['outside', ['passed'], 'expected'],
			['one', ['failed', 'passed'], 'flaky'],
			['two', ['skipped', 'passed'], 'expected'],
			['leader', ['failed', 'passed'], 'flaky'],
			['tail', ['skipped', 'passed'], 'expected'],
			['static tail', ['skipped', 'skipped'], 'skipped'],
			['runtime tail', ['skipped', 'skipped'], 'skipped'],
			['known tail', ['skipped', 'failed'], 'expected'],
			['early', ['failed', 'timedOut', 'passed'], 'flaky'],
			['late', ['skipped', 'passed'], 'expected'],
		]) {
			const cases = rows.filter((t) => t.titles.at(-1) === title);
			expect(cases, title).toHaveLength(2);
			for (const row of cases) {
				expect(row.attempts.map((a) => a.status)).toEqual(statuses);
				expect(row.outcome).toBe(outcome);
			}
		}
		const green = invoke(cwd, verifyArgs);
		expect(green.status, green.stderr).toBe(0);
		const stats = JSON.parse(green.stdout);
		expect(stats).toMatchObject({ tests: 27, retries: 20 });
		expect(stats.staticSkips).toHaveLength(4);
		expect(stats.runtimeSkips).toHaveLength(4);
		expect(stats.expectedFailures).toHaveLength(4);
		// The same genuine report without the hook's error is not evidence.
		const stream = spawnSync('unzip', ['-p', `${pool}/desktop-5-remainder.zip`, 'report.jsonl'], {
			env: process.env,
			timeout: 5000,
			encoding: 'utf8',
		});
		expect(stream.status).toBe(0);
		const events = stream.stdout
			.trimEnd()
			.split('\n')
			.map((line) => JSON.parse(line));
		const hook = events.find((e) => e.params?.step?.title === 'beforeAll hook').params.step.id;
		const end = events.find((e) => e.method === 'onStepEnd' && e.params.step.id === hook);
		expect(end.params.step.error.message).toBe('Error: setup');
		end.params.step.error = undefined;
		replaceArchive(root, 'desktop-5', zip(root, events));
		reject('no failed serial predecessor');
		return;
	}
	if (mode !== 'planned') {
		const total = mode === 'native' ? 21 : 70;
		merge(total);
		const rows = load(`${root}/merged.json`).results;
		const green = invoke(cwd, verifyArgs);
		expect(green.status, green.stderr).toBe(0);
		const stats = JSON.parse(green.stdout);
		expect(stats.tests).toBe(total);
		const followers = rows.filter((t) => t.titles.at(-1) === 'second');
		expect(followers).toHaveLength(mode === 'native' ? 2 : 4);
		for (const t of followers) {
			expect(t.attempts.map((a) => a.status)).toEqual(
				mode === 'native' ? ['skipped', 'passed'] : ['skipped', 'skipped', 'passed'],
			);
			expect(t.outcome).toBe('expected');
		}
		if (mode === 'native') {
			expect(rows.flatMap((t) => t.attempts)).toHaveLength(27);
			expect(stats.retries).toBe(6);
			expect(stats.runtimeSkips).toHaveLength(2);
			expect(rows.filter((t) => t.outcome === 'flaky')).toHaveLength(4);
			const missing = load(`${root}/desktop-5/lane.json`).passes[0].results;
			rmSync(`${pool}/desktop-5-native.zip`);
			merge(total - missing.length);
			reject(`merged missing identity ${missing[0].id}`);
		} else {
			expect(
				new Set(
					rows
						.filter((t) => t.titles[0] === 'same')
						.map((t) => JSON.stringify([t.project, t.file, t.repeatEachIndex])),
				).size,
			).toBe(8);
			const changing = rows.filter((t) => t.titles[0] === 'changing predecessor');
			const original = rows.filter((t) => t.titles[0] !== 'changing predecessor');
			expect(original).toHaveLength(54);
			expect(original.flatMap((t) => t.attempts.slice(1))).toHaveLength(64);
			expect(original.filter((t) => t.expectedStatus === 'failed')).toHaveLength(4);
			expect(
				original.filter((t) => t.expectedStatus === 'passed' && t.outcome === 'skipped'),
			).toHaveLength(12);
			expect(changing).toHaveLength(16);
			for (const t of changing) {
				const [statuses, outcome] = {
					early: [['passed', 'failed', 'passed'], 'flaky'],
					known: [['failed', 'skipped', 'failed'], 'expected'],
					runtime: [['skipped', 'skipped', 'skipped'], 'skipped'],
					late: [['failed', 'skipped', 'passed'], 'flaky'],
				}[t.titles[1]];
				expect(t.attempts.map((a) => a.status)).toEqual(statuses);
				expect(t.outcome).toBe(outcome);
			}
			expect(stats.retries).toBe(96);
			expect(stats.expectedFailures).toHaveLength(8);
			expect(stats.staticSkips).toHaveLength(12);
			expect(stats.runtimeSkips).toHaveLength(16);
		}
		return;
	}
	merge(13);
	const green = invoke(cwd, verifyArgs);
	expect(green.status, green.stderr).toBe(0);
	expect(JSON.parse(green.stdout)).toMatchObject({ tests: 13, retries: 2 });
	const laneFile = `${root}/desktop-1/lane.json`;
	const mergedFile = `${root}/merged.json`;
	const before = load(laneFile);
	const merged = load(mergedFile);
	checkGenuineFaults(root, reject);
	for (const [status, action] of [
		['failed', `throw Error('exhausted')`],
		['timedOut', 'test.setTimeout(250);await new Promise(()=>{})'],
	]) {
		const source = `${specs}/5.spec.ts`;
		const saved = readFileSync(source);
		writeFileSync(
			source,
			`import {test} from '@playwright/test';test('ordinary',async()=>{${action}});`,
		);
		const out = `${frontend}/${status}.json`;
		const blob = `${frontend}/failed-${status}/desktop-5-remainder.zip`;
		const failed = spawnSync(
			'node',
			[
				'node_modules/@playwright/test/cli.js',
				'test',
				'5.spec.ts',
				'--project=desktop',
				'--workers=1',
				'--retries=2',
				`--reporter=blob,${reporter}`,
			],
			{
				cwd: frontend,
				env: { ...env, OUT: out, PLAYWRIGHT_BLOB_OUTPUT_FILE: blob },
				encoding: 'utf8',
				timeout: 30000,
				killSignal: 'SIGKILL',
			},
		);
		expect(failed.status, failed.stderr).toBe(1);
		const report = load(out);
		expect(report.status).toBe('failed');
		expect(report.results[0].outcome).toBe('unexpected');
		expect(report.results[0].attempts.map((a) => a.status)).toEqual([status, status, status]);
		const file = `${root}/desktop-5/lane.json`;
		const original = readFileSync(file);
		const archive = `${root}/desktop-5/desktop-5-remainder.zip`;
		const originalBytes = readFileSync(archive);
		const lane = load(file);
		Object.assign(lane.passes[0], {
			status: report.status,
			results: report.results,
			blobDigest: blobDigest(blob),
		});
		writeFileSync(file, JSON.stringify(lane));
		writeFileSync(archive, readFileSync(blob));
		reject('desktop-5-remainder.zip pass status mismatch');
		writeFileSync(archive, originalBytes);
		writeFileSync(file, original);
		writeFileSync(source, saved);
	}
	const foreign = invoke(cwd, verifyArgs, { ...env, GITHUB_RUN_ID: '456' });
	expect(foreign.status).toBe(1);
	expect(foreign.stderr).toContain('run.runId');
	for (const file of [laneFile, mergedFile]) {
		const data = load(file);
		const row = (data.results ?? data.passes[1].results).find(
			(r) => r.project === 'desktop' && r.attempts.length === 2,
		);
		row.attempts.shift();
		row.attempts[0].retry = 0;
		row.outcome = 'expected';
		writeFileSync(file, JSON.stringify(data));
	}
	reject('status mismatch');
	writeFileSync(laneFile, JSON.stringify(before));
	writeFileSync(mergedFile, JSON.stringify(merged));
	const a = readFileSync(`${pool}/desktop-1-remainder.zip`);
	const b = readFileSync(`${pool}/desktop-2-remainder.zip`);
	replaceArchive(root, 'desktop-1', b);
	replaceArchive(root, 'desktop-2', a);
	reject('blob identities');
	replaceArchive(root, 'desktop-1', a);
	replaceArchive(root, 'desktop-2', b);
	// Repack just the mobile static test with desktop-5's ID. Leave
	// all nine ZIPs in the receipts but replay only eight of them.
	const desktopId = plans['desktop-5'].passes[0].assigned[0];
	const mobileId = plans['mobile-3'].passes[0].assigned[0];
	const mobileArchive = `${pool}/mobile-3-remainder.zip`;
	const originalZip = readFileSync(mobileArchive);
	const stream = spawnSync('unzip', ['-p', mobileArchive, 'report.jsonl'], {
		timeout: 5000,
		encoding: 'utf8',
		env: process.env,
	});
	expect(stream.status).toBe(0);
	const repacked = zip(
		root,
		stream.stdout
			.replaceAll(mobileId, desktopId)
			.trimEnd()
			.split('\n')
			.map((line) => JSON.parse(line)),
	);
	const originals = new Map();
	for (const file of [
		`${root}.expected.json`,
		...[1, 2, 3].map((i) => `${root}/mobile-${i}/lane.json`),
	]) {
		const original = readFileSync(file, 'utf8');
		originals.set(file, original);
		const data = JSON.parse(original.replaceAll(mobileId, desktopId));
		const entry = data.mobile ?? data;
		Object.assign(entry, makeCensus(entry.run, 'mobile', entry.tests));
		writeFileSync(file, JSON.stringify(data));
	}
	replaceArchive(root, 'mobile-3', repacked);
	writeFileSync(mobileArchive, repacked);
	const excluded = `${pool}/desktop-5-remainder.zip`;
	rmSync(excluded);
	merge(12, 'collision');
	expect(load(mergedFile).results.find((t) => t.id === desktopId).project).toBe('mobile');
	reject(`merged missing identity ${desktopId} (desktop`);
	for (const [file, original] of originals) writeFileSync(file, original);
	replaceArchive(root, 'mobile-3', originalZip);
	writeFileSync(mobileArchive, originalZip);
	merge(12, 'unique');
	reject(`merged missing identity ${desktopId} (desktop`);
	writeFileSync(excluded, readFileSync(`${root}/desktop-5/desktop-5-remainder.zip`));
	writeFileSync(mergedFile, JSON.stringify(merged));
	const shortened = lists.desktop.tests.filter((t) => !t.file.endsWith('/6.spec.ts'));
	const assigned = shortened.filter((t) => t.file.endsWith('/1.spec.ts')).map((t) => t.id);
	before.passes[1] = execute('desktop-1', { name: 'remainder', assigned });
	writeFileSync(laneFile, JSON.stringify(before));
	merge(12);
	reject('desktop-1 planned partitions');
	for (let n = 1; n <= 5; n++) {
		const file = `${root}/desktop-${n}/lane.json`;
		writeFileSync(
			file,
			JSON.stringify({
				...load(file),
				tests: shortened,
				censusDigest: hash(JSON.stringify(shortened)),
			}),
		);
	}
	reject('desktop-1 census identities');
}

// Every mutation starts from the same genuine 13-case execution and replay.
function checkGenuineFaults(root, reject) {
	const input = `${root}.expected.json`;
	const merged = `${root}/merged.json`;
	const file = (id) => `${root}/${id}/lane.json`;
	const lanes = [
		'desktop-1',
		'desktop-2',
		'desktop-3',
		'desktop-4',
		'desktop-5',
		'mobile-1',
		'mobile-2',
		'mobile-3',
	];
	const desktop = lanes.slice(0, 5).map(file);
	const originals = new Map();
	function put(path, data) {
		if (!originals.has(path)) originals.set(path, readFileSync(path));
		writeFileSync(path, Buffer.isBuffer(data) ? data : JSON.stringify(data));
	}
	function change(path, edit) {
		const data = load(path);
		edit(data);
		put(path, data);
	}
	function check(diagnosis) {
		reject(diagnosis);
		for (const [path, data] of originals) writeFileSync(path, data);
		originals.clear();
	}
	for (const field of ['sha', 'runId', 'attempt', 'lockDigest', 'configDigest']) {
		change(desktop[2], (lane) => {
			lane.run[field] = 'other';
		});
		check(`desktop-3 run.${field}`);
	}
	for (const [field, value, diagnosis] of [
		['status', 'interrupted', 'status mismatch'],
		['status', 'timedOut', 'status mismatch'],
		['ended', false, 'missing end'],
		['started', false, 'missing start'],
	]) {
		change(merged, (data) => {
			data.results[0].attempts[0][field] = value;
		});
		check(diagnosis);
	}
	change(merged, (data) => {
		data.results[0] = data.results[1];
	});
	check('duplicate identity');
	change(merged, (data) => {
		data.results[0].project = 'other';
	});
	check('project mismatch');
	const ordinary = load(desktop[4]).passes[0].results[0];
	change(merged, (data) => {
		data.results.find((t) => t.id === ordinary.id).id = 'substitute';
	});
	check('extra identity');
	for (const path of [input, ...desktop])
		change(path, (data) => {
			const source = data.desktop ?? data;
			const added = { ...source.tests[0], id: 'extra', titles: ['newly listed'] };
			Object.assign(source, makeCensus(source.run, 'desktop', [...source.tests, added]));
		});
	check('unassigned desktop tests');
	for (const path of [input, ...desktop])
		change(path, (data) => {
			const source = data.desktop ?? data;
			Object.assign(
				source,
				makeCensus(
					source.run,
					'desktop',
					source.tests.filter((t) => t.id !== ordinary.id),
				),
			);
		});
	check(`unexpected or duplicate ${ordinary.id}`);
	for (const path of [input, desktop[0]])
		change(path, (data) => {
			data.a11y = makeCensus(data.run ?? data.desktop.run, 'desktop', [
				{ ...ordinary, id: 'other' },
			]);
		});
	check('ambiguous test');
	for (const [index, status, reason] of [
		[2, 'passed', null],
		[3, 'passed', null],
		[4, 'skipped', 'scheduled'],
	]) {
		const pass = load(desktop[index]).passes[0];
		const row = pass.results[0];
		row.outcome = status === 'passed' ? 'expected' : 'skipped';
		Object.assign(row.attempts[0], { status, reason });
		if (index === 2) {
			row.expectedStatus = 'passed';
			for (const path of desktop)
				change(path, (data) => {
					data.tests.find((t) => t.id === row.id).expectedStatus = 'passed';
					data.censusDigest = hash(JSON.stringify(data.tests));
				});
		}
		change(desktop[index], (data) => {
			data.passes[0] = pass;
		});
		change(merged, (data) => {
			data.results[data.results.findIndex((t) => t.id === row.id)] = row;
		});
		check(index === 2 ? 'desktop-1 census identities' : 'status mismatch');
	}
	for (const id of lanes)
		change(file(id), (lane) => {
			for (const pass of lane.passes) {
				const name = `${id}-${pass.name}.zip`;
				put(`${root}/${id}/${name}`, Buffer.from(name));
				pass.blobDigest = hash(name);
			}
		});
	check('fake or corrupt blob ZIP');
	const archive = `${root}/desktop-5/desktop-5-remainder.zip`;
	for (const [bytes, diagnosis] of [
		[Buffer.alloc(0), 'empty blob'],
		[readFileSync(archive).subarray(0, -30), 'fake or corrupt blob ZIP'],
	]) {
		put(archive, bytes);
		change(desktop[4], (data) => {
			data.passes[0].blobDigest = hash(bytes);
		});
		check(diagnosis);
	}
	const renamed = `${root}/desktop-5/desktop-5-priority.zip`;
	const bytes = readFileSync(archive);
	writeFileSync(renamed, bytes);
	rmSync(archive);
	change(desktop[4], (data) => {
		data.passes[0].name = 'priority';
	});
	check('desktop-5 planned partitions');
	writeFileSync(archive, bytes);
	rmSync(renamed);
}
test('independently listed accessibility cannot duplicate a desktop natural key under a new ID', () =>
	sandbox((cwd) => {
		const set = fixture();
		const lane = set.lanes[0];
		const duplicate = { ...lane.tests[0], id: 'access-only' };
		lane.a11y = census([duplicate]);
		Object.assign(lane.passes[0], { assigned: [duplicate.id], results: [result(duplicate)] });
		replay(set);
		materialize(`${cwd}/${dir}`, set, expectedInput(set));
		const out = invoke(cwd, verifyArgs);
		expect(out.status).toBe(1);
		expect(out.stderr).toContain('ambiguous test');
	}));
function control(cwd, change) {
	const set = fixture();
	const other = { ...run, runId: '456' };
	for (const lane of set.lanes) {
		lane.passes.at(-1).name = 'native';
	}
	change(set, other);
	for (const lane of set.lanes) lane.run = other;
	set.lanes[0].a11y.run = other;
	set.merged.run = other;
	replay(set);
	const folder = `${cwd}/control`;
	materialize(folder, set, expectedInput(set));
	return { dir: folder, run: other, expected: `${folder}.expected.json` };
}
test('qualification compares skip identities independent of lane or run order', () =>
	sandbox((cwd) => {
		const candidate = fixture();
		const secondSkip = (lanes) => {
			const row = lanes[4].passes[0].results[0];
			row.outcome = 'skipped';
			Object.assign(row.attempts[0], { status: 'skipped', reason: 'other skip' });
		};
		secondSkip(candidate.lanes);
		replay(candidate);
		materialize(`${cwd}/${dir}`, candidate);
		const native = control(cwd, ({ lanes }) => {
			secondSkip(lanes);
			[lanes[1].passes, lanes[3].passes] = [lanes[3].passes, lanes[1].passes];
			[lanes[1].passes, lanes[4].passes] = [lanes[4].passes, lanes[1].passes];
		});
		expect(() =>
			compareSkips({ dir: `${cwd}/${dir}`, run, expected: `${cwd}/${dir}.expected.json` }, native),
		).not.toThrow();
	}));
for (const [label, change] of [
	[
		'declared failure changed to ordinary pass',
		({ lanes }) => {
			for (const lane of lanes.slice(0, 5)) {
				lane.tests[1].expectedStatus = 'passed';
				lane.censusDigest = hash(JSON.stringify(lane.tests));
			}
			lanes[1].passes[0].results = [result(lanes[1].tests[1])];
		},
	],
	[
		'different SHA',
		(_, other) => {
			other.sha = 'c'.repeat(40);
		},
	],
	[
		'different lock',
		(_, other) => {
			other.lockDigest = hash('stale');
		},
	],
	[
		'different config',
		(_, other) => {
			other.configDigest = hash('stale');
		},
	],
	[
		'different case',
		({ lanes }) => {
			const changed = receipt('desktop', 'desktop6');
			for (const lane of lanes.slice(0, 5))
				Object.assign(lane, census([...lane.tests.slice(0, 4), changed]));
			Object.assign(lanes[4].passes[0], { assigned: [changed.id], results: [result(changed)] });
		},
	],
	[
		'scheduled control',
		({ lanes }) => {
			for (const l of lanes.slice(5)) l.passes[0].name = 'remainder';
		},
	],
	[
		'runtime skip drift',
		({ lanes }) => {
			lanes[3].passes[0].results[0].attempts[0].reason = 'different reason';
		},
	],
	[
		'missing runtime skip',
		({ lanes }) => {
			lanes[3].passes[0].results = [result(lanes[3].tests[3])];
		},
	],
])
	test(`qualification refuses ${label}`, () =>
		sandbox((cwd) => {
			materialize(`${cwd}/${dir}`, fixture());
			const native = control(cwd, change);
			expect(() =>
				compareSkips(
					{ dir: `${cwd}/${dir}`, run, expected: `${cwd}/${dir}.expected.json` },
					native,
				),
			).toThrow('native');
		}));
function addPriority(set) {
	const extra = receipt('desktop', 'desktop5');
	for (const lane of set.lanes.slice(0, 5)) Object.assign(lane, census([...lane.tests, extra]));
	set.lanes[1].passes.unshift({
		name: 'priority',
		assigned: [extra.id],
		results: [result(extra)],
		status: 'passed',
	});
}
test('mixed priority and remainder allow a reordered merge and a second retry', () =>
	sandbox((cwd) => {
		const set = fixture();
		addPriority(set);
		set.lanes[2].passes[0].name = 'priority';
		const more = [receipt('desktop', 'desktop6'), receipt('desktop', 'desktop7')];
		for (const lane of set.lanes.slice(0, 5)) Object.assign(lane, census([...lane.tests, ...more]));
		const pass = set.lanes[1].passes[0];
		pass.assigned.unshift('desktop7', 'desktop6');
		pass.results.push(result(more[1]), result(more[0]));
		const attempts = set.lanes[0].passes[1].results[0].attempts;
		attempts[1].retry = 2;
		attempts.splice(1, 0, { ...attempts[0], retry: 1, status: 'timedOut' });
		replay(set);
		materialize(`${cwd}/${dir}`, set, expectedInput(set));
		expect(verify(`${cwd}/${dir}`, run, `${cwd}/${dir}.expected.json`)).toMatchObject({
			tests: 12,
			retries: 2,
		});
	}));
for (const [fault, mutate] of [
	[
		'unexpected despite successful retry',
		(row) => {
			row.attempts[0].retry = 1;
			row.attempts.unshift({ ...row.attempts[0], retry: 0, status: 'failed' });
			row.outcome = 'unexpected';
		},
	],
	[
		'terminal timeout',
		(row) => {
			row.attempts[0].status = 'timedOut';
		},
	],
	[
		'unexpected verdict',
		(row) => {
			row.outcome = 'unexpected';
		},
	],
	[
		'unrecorded flaky',
		(row) => {
			row.attempts.unshift({ ...row.attempts[0], status: 'failed' });
			row.attempts[1].retry = 1;
		},
	],
	[
		'rewritten expectation',
		(row) => {
			row.expectedStatus = 'failed';
			row.attempts[0].status = 'failed';
		},
	],
	[
		'missing attempts',
		(row) => {
			row.attempts = [];
		},
	],
	[
		'missing begin',
		(row) => {
			row.attempts[0].started = undefined;
		},
	],
	[
		'missing end',
		(row) => {
			row.attempts[0].ended = false;
		},
	],
	[
		'absent end field in both reports',
		(row) => {
			row.attempts[0].ended = undefined;
		},
	],
	[
		'retry gap',
		(row) => {
			row.attempts[0].retry = 1;
		},
	],
	[
		'failure',
		(row) => {
			row.attempts[0].status = 'failed';
		},
	],
	[
		'failed retry labeled flaky',
		(row) => {
			row.attempts[0].status = 'failed';
			row.attempts.push({ ...row.attempts[0], retry: 1 });
			row.outcome = 'flaky';
		},
	],
	[
		'unreported outcome',
		(row) => {
			row.outcome = undefined;
		},
	],
	[
		'missing reason field',
		(row) => {
			row.attempts[0].reason = undefined;
		},
	],
	[
		'interruption before retry',
		(row) => {
			row.attempts.push({ ...row.attempts[0], retry: 1 });
			row.attempts[0].status = 'interrupted';
			row.outcome = 'flaky';
		},
	],
	[
		'extra retries',
		(row) => {
			for (const retry of [1, 2, 3]) row.attempts.push({ ...row.attempts[0], retry });
		},
	],
	[
		'skip without reason',
		(row) => {
			row.attempts[0].status = 'skipped';
			row.outcome = 'skipped';
		},
	],
	[
		'skip after failure',
		(row) => {
			row.attempts.push({ ...row.attempts[0], retry: 1, status: 'skipped', reason: 'later' });
			row.attempts[0].status = 'failed';
			row.outcome = 'skipped';
		},
	],
])
	test(`matching reports cannot hide ${fault}`, () =>
		sandbox((cwd) => {
			const set = fixture();
			mutate(set.lanes[4].passes[0].results[0]);
			replay(set);
			materialize(`${cwd}/${dir}`, set);
			expect(() => verify(`${cwd}/${dir}`, run, `${cwd}/${dir}.expected.json`)).toThrow(
				{
					'rewritten expectation': 'identity desktop4',
					'terminal timeout': 'status mismatch desktop4',
					'unexpected despite successful retry': 'outcome mismatch desktop4',
					'unexpected verdict': 'outcome mismatch desktop4',
					'unrecorded flaky': 'unrecorded flaky outcome desktop4',
					'missing attempts': 'empty or invalid list',
					'missing begin': 'missing start desktop4',
					'missing end': 'missing end desktop4',
					'absent end field in both reports': 'missing end desktop4',
					'retry gap': /^retry mismatch desktop4\n/u,
					failure: 'status mismatch desktop4',
					'failed retry labeled flaky': 'status mismatch desktop4',
					'unreported outcome': 'outcome mismatch desktop4',
					'missing reason field': 'invalid reason desktop4',
					'interruption before retry': 'invalid attempt desktop4',
					'extra retries': 'extra retries',
					'skip without reason': 'unexplained runtime skip desktop4',
					'skip after failure': 'skip after retry desktop4',
				}[fault],
			);
		}));
for (const [fault, mutate] of [
	[
		'skip outcome',
		(lanes) => {
			lanes[2].passes[0].results[0].outcome = 'expected';
		},
	],
	[
		'static skip mislabeled',
		(lanes) => {
			lanes[2].passes[0].results[0].attempts[0].reason = 'runtime';
		},
	],
	[
		'expected failure skipped',
		(lanes) => {
			const row = lanes[1].passes[0].results[0];
			row.outcome = 'skipped';
			Object.assign(row.attempts[0], { status: 'skipped', reason: 'runtime' });
		},
	],
	['missing accessibility pass', (lanes) => lanes[0].passes.shift()],
	[
		'missing pass status',
		(lanes) => {
			lanes[0].passes[0].status = undefined;
		},
	],
	[
		'extra accessibility census',
		(lanes) => {
			lanes[1].a11y = lanes[0].a11y;
		},
	],
	[
		'stale accessibility census',
		(lanes) => {
			lanes[0].a11y.run.attempt = '1';
		},
	],
	[
		'overlapping accessibility',
		(lanes) => {
			const test = lanes[0].a11y.tests[0];
			for (const lane of lanes.slice(0, 5)) Object.assign(lane, census([test, ...lane.tests]));
		},
	],
	[
		'swapped accessibility',
		(lanes) => {
			const [a, b] = lanes[0].passes;
			[a.assigned, b.assigned] = [b.assigned, a.assigned];
			[a.results, b.results] = [b.results, a.results];
		},
	],
	[
		'mixed fallback',
		(lanes) => {
			lanes[5].passes[0].name = 'priority';
		},
	],
	[
		'unknown partition',
		(lanes) => {
			lanes[2].passes[0].name = 'unknown';
		},
	],
	[
		'empty partition',
		(lanes) => {
			lanes[3].passes.unshift({ name: 'priority', status: 'passed', assigned: [], results: [] });
		},
	],
	[
		'assignment substitution',
		(lanes) => {
			lanes[4].passes[0].assigned = ['other'];
		},
	],
	[
		'failed invocation',
		(lanes) => {
			lanes[1].passes[0].status = 'failed';
		},
	],
	[
		'duplicate across lanes',
		(lanes) => {
			const p = lanes[3].passes[0];
			p.results.push(lanes[1].passes[0].results[0]);
			p.assigned.push('desktop1');
		},
	],
	[
		'unassigned case',
		(lanes) => {
			for (const lane of lanes.slice(0, 5))
				Object.assign(lane, census([...lane.tests, receipt('desktop', 'new')]));
		},
	],
	[
		'divergent independent lists',
		(lanes) => Object.assign(lanes[3], census(lanes[3].tests.slice(1))),
	],
	[
		'uniformly missing plan digest',
		(lanes) => {
			for (const lane of lanes) lane.planDigest = undefined;
		},
	],
])
	test(`partition proof rejects ${fault}`, () =>
		sandbox((cwd) => {
			const set = fixture();
			mutate(set.lanes);
			replay(set);
			materialize(`${cwd}/${dir}`, set);
			expect(() => verify(`${cwd}/${dir}`, run, `${cwd}/${dir}.expected.json`)).toThrow(
				{
					'duplicate across lanes': 'unexpected or duplicate',
					'skip outcome': 'skip outcome mismatch',
					'static skip mislabeled': 'static skip reason mismatch',
					'expected failure skipped': 'unexpected runtime skip',
					'stale accessibility census': 'desktop-1 a11y run.attempt',
					'swapped accessibility': 'unexpected or duplicate',
					'assignment substitution': 'assignment desktop-5',
					'uniformly missing plan digest': 'invalid plan digest',
					'missing pass status': 'pass status mismatch',
				}[fault],
			);
		}));
for (const [fault, mutate] of [
	['extra lane', (root) => mkdirSync(`${root}/desktop-6`)],
	['unclaimed blob', (root) => writeFileSync(`${root}/desktop-1/other.zip`, 'other')],
	['changed bytes', (root) => writeFileSync(`${root}/desktop-1/desktop-1-a11y.zip`, 'new')],
	[
		'missing lane ID',
		(root) => {
			const path = `${root}/desktop-2/lane.json`;
			writeFileSync(path, JSON.stringify({ ...load(path), shard: undefined }));
		},
	],
	[
		'duplicate lane ID',
		(root) => {
			const path = `${root}/desktop-2/lane.json`;
			writeFileSync(path, JSON.stringify({ ...load(path), shard: 1 }));
		},
	],
	[
		'duplicate blob with valid digest',
		(root) => {
			const path = `${root}/desktop-2/lane.json`;
			const lane = load(path);
			const bytes = readFileSync(`${root}/desktop-1/desktop-1-a11y.zip`);
			writeFileSync(`${root}/desktop-2/desktop-2-remainder.zip`, bytes);
			lane.passes[0].blobDigest = hash(bytes);
			writeFileSync(path, JSON.stringify(lane));
		},
	],
])
	test(`artifact proof rejects ${fault}`, () =>
		sandbox((cwd) => {
			const root = `${cwd}/${dir}`;
			materialize(root, fixture());
			mutate(root);
			expect(() => verify(root, run, `${root}.expected.json`)).toThrow(
				{
					'changed bytes': 'blob digest mismatch',
					'duplicate blob with valid digest': 'duplicate blob',
					'duplicate lane ID': 'lane ID mismatch',
					'missing lane ID': 'lane ID mismatch',
				}[fault],
			);
		}));
test('CLI accounts for 5+3 lanes, native fallback, accessibility, retries, expected failures and both skip kinds', () =>
	sandbox((cwd) => {
		materialize(`${cwd}/${dir}`, fixture());
		const out = invoke(cwd, verifyArgs);
		expect(out.stderr).toBe('');
		expect(out.status).toBe(0);
		expect(JSON.parse(out.stdout)).toEqual({
			tests: 9,
			retries: 1,
			expectedFailures: ['desktop1', 'mobile1'],
			staticSkips: ['desktop2', 'mobile2'],
			runtimeSkips: [{ id: 'desktop3', reason: 'desktop layout unavailable' }],
		});
	}));
const diagnostics = {
	'missing lane': 'mobile-3/lane.json',
	'missing blob': 'desktop-1-a11y.zip',
	'empty blob': 'empty blob',
	'equal-count duplicate': 'duplicate identity',
	'wrong project': 'project mismatch',
	SHA: 'run.sha',
	attempt: 'run.attempt',
	'census digest': 'census digest',
	'plan digest': 'mobile-3 plan digest',
	'missing end': 'missing end',
	'unexpected failure': 'status mismatch',
	garbage: 'JSON Parse error',
	truncated: 'JSON Parse error',
};
for (const [label, mutate, diagnostic] of [
	[
		'merged ID substituted on unchanged natural key',
		({ merged }) => {
			merged.results[0].id = 'foreign';
		},
		'merged foreign extra identity',
	],
	[
		'static skip only on retry',
		({ lanes }) => {
			const row = lanes[2].passes[0].results[0];
			row.attempts.unshift({ ...row.attempts[0], status: 'passed' });
			row.attempts[1].retry = 1;
		},
		'status mismatch desktop2',
	],
	[
		'merged declaration rewrite',
		({ merged }) => {
			merged.results[0].expectedStatus = 'failed';
		},
		'merged a11y identity',
	],
	[
		'unanimous wrong plan digest',
		({ lanes }) => {
			for (const lane of lanes.slice(0, 5)) lane.planDigest = hash('different desktop plan');
		},
		'desktop-1 plan digest',
	],
	[
		'missing run',
		({ lanes }) => {
			lanes[1].run = undefined;
		},
		'desktop-2 run.sha',
	],
	[
		'missing accessibility census',
		({ lanes }) => {
			lanes[0].a11y = undefined;
		},
		'missing accessibility census',
	],
	[
		'missing plan',
		(_, root) => {
			const file = `${root}.expected.json`;
			const input = load(file);
			input.plans['mobile-2'] = undefined;
			writeFileSync(file, JSON.stringify(input));
		},
		'mobile-2 missing independent plan',
	],
	[
		'malformed attempts',
		({ merged }) => {
			merged.results[0].attempts = { 0: merged.results[0].attempts[0], length: 1 };
		},
		'retry count mismatch',
	],
	[
		'duplicate lane ID',
		(_, root) => {
			const file = `${root}/desktop-2/lane.json`;
			writeFileSync(file, JSON.stringify({ ...load(file), shard: 1 }));
		},
		'desktop-2 lane ID mismatch',
	],
	['missing desktop lane', ({ lanes }) => lanes.splice(4, 1), 'desktop-5/lane.json'],
	[
		'extra accessibility',
		({ lanes }) => {
			lanes[1].a11y = lanes[0].a11y;
		},
		'unexpected accessibility census',
	],
	[
		'interrupt then pass',
		({ lanes }) => {
			lanes[0].passes[1].results[0].attempts[0].status = 'interrupted';
		},
		'invalid attempt',
	],
	[
		'missing then pass',
		({ lanes }) => {
			lanes[0].passes[1].results[0].attempts[0].ended = false;
		},
		'missing end desktop0',
	],
	[
		'static to pass',
		({ lanes }) => {
			lanes[2].passes[0].results[0].attempts[0].status = 'passed';
		},
		'status mismatch desktop2',
	],
	[
		'retry as new',
		({ lanes }) => {
			const p = lanes[1].passes[0];
			p.results.push(result(receipt('desktop', 'new')));
			p.assigned.push('new');
		},
		'unexpected or duplicate new',
	],
	[
		'aligned duplicate',
		({ lanes }) => {
			const p = lanes[1].passes[0];
			p.results.push(p.results[0]);
			p.assigned.push(p.assigned[0]);
		},
		'unexpected or duplicate desktop1',
	],
	[
		'duplicate assignment mismatch',
		({ lanes }) => {
			const p = lanes[1].passes[0];
			p.results[0] = lanes[2].passes[0].results[0];
		},
		'assignment desktop-2',
	],
	['merged missing case', ({ merged }) => merged.results.pop(), 'merged missing identity mobile2'],
	[
		'merged extra case',
		({ merged }) => merged.results.push({ id: 'unknown' }),
		'merged unknown extra identity',
	],
	[
		'merged missing start',
		({ merged }) => {
			merged.results[0].attempts[0].started = false;
		},
		'missing start',
	],
	[
		'merged dropped retry',
		({ merged }) => merged.results[1].attempts.pop(),
		'retry count mismatch',
	],
	[
		'merged retry number',
		({ merged }) => {
			merged.results[0].attempts[0].retry = 2;
		},
		'retry or reason',
	],
	[
		'merged title',
		({ merged }) => {
			merged.results[0].titles = ['other'];
		},
		'merged a11y identity',
	],
	[
		'merged outcome',
		({ merged }) => {
			merged.results[0].outcome = 'unexpected';
		},
		'merged a11y outcome',
	],
	[
		'merged header',
		({ merged }) => {
			merged.status = 'failed';
		},
		'merged version or status',
	],
	[
		'merged stale',
		({ merged }) => {
			merged.run.attempt = '1';
		},
		'merged run.attempt',
	],
	[
		'stale lock',
		({ lanes }) => {
			lanes[2].run.lockDigest = hash('other');
		},
		'desktop-3 run.lockDigest',
	],
	[
		'stale config',
		({ lanes }) => {
			lanes[2].run.configDigest = hash('other');
		},
		'desktop-3 run.configDigest',
	],
	[
		'stale run',
		({ lanes }) => {
			lanes[2].run.runId = '456';
		},
		'desktop-3 run.runId',
	],
	[
		'relabel partition',
		({ lanes }) => {
			lanes[1].passes[0].name = 'priority';
		},
		'desktop-2 planned partitions',
	],
	[
		'rehashed expectation',
		(set) => {
			for (const l of set.lanes.slice(0, 5)) {
				l.tests[2].expectedStatus = 'passed';
				l.censusDigest = hash(JSON.stringify(l.tests));
			}
			set.lanes[2].passes[0].results = [result(set.lanes[2].tests[2])];
			replay(set);
		},
		'desktop-1 census identities',
	],
	['missing lane', ({ lanes }) => lanes.pop()],
	['missing blob', (_, root) => rmSync(`${root}/desktop-1/desktop-1-a11y.zip`)],
	['empty blob', (_, root) => writeFileSync(`${root}/mobile-1/mobile-1-native.zip`, '')],
	[
		'equal-count duplicate',
		({ merged }) => {
			merged.results[0] = merged.results[1];
		},
	],
	[
		'wrong project',
		({ merged }) => {
			merged.results[0].project = 'mobile';
		},
	],
	[
		'SHA',
		({ lanes }) => {
			lanes[2].run.sha = 'b'.repeat(40);
		},
	],
	[
		'attempt',
		({ lanes }) => {
			lanes[4].run.attempt = '1';
		},
	],
	[
		'census digest',
		({ lanes }) => {
			lanes[0].censusDigest = hash('other');
		},
	],
	[
		'plan digest',
		({ lanes }) => {
			lanes[7].planDigest = hash('other');
		},
	],
	[
		'missing end',
		({ merged }) => {
			merged.results[0].attempts[0].ended = undefined;
		},
	],
	[
		'unexpected failure',
		({ merged }) => {
			merged.results[0].attempts[0].status = 'failed';
		},
	],
	['garbage', (_, root) => writeFileSync(`${root}/merged.json`, 'garbage')],
	['truncated', (_, root) => writeFileSync(`${root}/desktop-4/lane.json`, '{"version":')],
]) {
	test(`CLI refuses ${label} and retains diagnostics`, () =>
		sandbox((cwd) => {
			const root = `${cwd}/${dir}`;
			const set = fixture();
			if (mutate.length === 1) mutate(set);
			materialize(root, set);
			if (mutate.length === 2) mutate(set, root);
			const before = readFileSync(`${root}/merged.json`);
			const out = invoke(cwd, verifyArgs);
			expect(out.status).toBe(1);
			expect(out.stderr).toContain('Re-run all jobs');
			expect(out.stderr).toContain(diagnostic ?? diagnostics[label]);
			expect(out.stdout).toBe('');
			expect(readFileSync(`${root}/merged.json`)).toEqual(before);
		}));
}
