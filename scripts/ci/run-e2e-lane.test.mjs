import { expect, onTestFinished, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	watch,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

const hash = (text) => createHash('sha256').update(text).digest('hex');
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const impact = JSON.stringify(['apps/frontend/src/WifiCard.ts']);
const first = { PROJECT: 'desktop', SHARD: '1', TOTAL_SHARDS: '5' };

function tiny() {
	const parent = resolve('apps/frontend/test-results');
	mkdirSync(parent, { recursive: true });
	const cwd = mkdtempSync(`${parent}/lane-`);
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	function put(path, text) {
		mkdirSync(dirname(`${cwd}/${path}`), { recursive: true });
		writeFileSync(`${cwd}/${path}`, text);
	}
	put('package.json', '{"workspaces":["apps/frontend"]}');
	put(
		'apps/frontend/package.json',
		JSON.stringify({
			name: 'frontend',
			scripts: { 'test:e2e': json('apps/frontend/package.json').scripts['test:e2e'] },
		}),
	);
	symlinkSync(resolve('apps/frontend/node_modules'), `${cwd}/apps/frontend/node_modules`);
	for (const file of ['run-e2e-lane', 'e2e-plan', 'e2e-reporter', 'e2e-receipts']) {
		put(`scripts/ci/${file}.mjs`, readFileSync(`${import.meta.dirname}/${file}.mjs`));
	}
	for (const path of [
		'bun.lock',
		'packages/i18n/generated/eager.js',
		'apps/backend/config.json',
		'apps/backend/auth_tokens.json',
		'apps/backend/.e2e-auth-token',
	])
		put(path, 'fixture');
	const config = `import './phase.cjs';
		export default {testDir:'tests/e2e',workers:1,retries:1,fullyParallel:true,
		projects:[{name:'desktop'},{name:'mobile'}]}`;
	put(
		'apps/frontend/phase.cjs',
		`
		const phase=process.argv.includes('merge-reports')?'merge':process.argv.includes('--list')
			? process.argv.includes('a11y.spec.ts')?'access-list':process.argv.some(a=>a.startsWith('--shard='))?'native-list':'list'
			:process.env.CERAUI_REPORT?.split('/').pop().split('-')[0];
		if(phase && process.env.HOLD_PHASE===phase){
			const fs=require('node:fs');
			fs.writeFileSync(process.env.CERAUI_LIST_FILE||process.env.CERAUI_REPORT,'{');
			if(phase==='merge'){
				fs.mkdirSync(process.env.PLAYWRIGHT_HTML_OUTPUT_DIR,{recursive:true});
				fs.writeFileSync(process.env.PLAYWRIGHT_HTML_OUTPUT_DIR+'/index.html','partial');
			}
			const child=require('node:child_process').spawn(process.execPath,['-e',
				"console.log('phase-ready:'+process.ppid+':'+process.pid);setTimeout(()=>process.exit(1),15000)"],
				{stdio:'inherit',timeout:15000,killSignal:'SIGKILL'});
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);
			throw Error('uncancelled writer');
		}`,
	);
	put('apps/frontend/playwright.config.ts', config);
	const specs = {
		one: `test('retry',({},info)=>{if(!info.retry) throw Error('once')})`,
		two: `test.skip('known',()=>{})`,
		three: `test('runtime',()=>test.skip(true,'layout unavailable'))`,
		four: `test.fail('known failure',()=>{throw Error('expected')})`,
		wifi: `let ready=false;test.describe.serial('pair',()=>{
			test('prepare',({},info)=>{
				if(process.env.RETRY_PAIR && !info.retry)throw Error('retry pair');
				ready=true
			});
			test('consume',()=>{if(!ready||process.env.FAULT)throw Error('priority fault')})
		})`,
		'other $(false)': `test('$(false); "data"',()=>{if(process.env.FAULT==='1')throw Error('missed fault')})`,
	};
	const rows = Object.keys(specs).map((name, i) => ({
		file: `apps/frontend/tests/e2e/${name}.spec.ts`,
		count: 1,
		ms: [100, 90, 80, 70, 60, 10][i],
	}));
	put(
		'scripts/ci/e2e-costs.json',
		JSON.stringify({
			version: 1,
			lockDigest: hash('fixture'),
			configDigest: hash(config),
			a11yMs: 1,
			sources: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
			projects: { desktop: rows, mobile: rows },
		}),
	);
	for (const [name, body] of Object.entries({
		...specs,
		a11y: `test('axe @a11y',()=>{})`,
		excluded: `for(const tag of ['@visual','@gallery','@premigration-upgrade','@a11y'])test(tag,()=>{throw Error(tag)})`,
	}))
		put(
			`apps/frontend/tests/e2e/${name}.spec.ts`,
			`import {test} from '@playwright/test';${body};`,
		);
	const env = {
		CI: 'true',
		CERAUI_E2E_ISOLATED: '1',
		GITHUB_RUN_ID: '456',
		GITHUB_RUN_ATTEMPT: '2',
		GITHUB_SHA: 'b'.repeat(40),
		GITHUB_EVENT_NAME: 'pull_request',
		E2E_IMPACT: impact,
		PATH: process.env.PATH,
		HOME: cwd,
	};
	function cli(command, vars = {}, exit = 0) {
		const child = spawnSync(process.execPath, ['scripts/ci/run-e2e-lane.mjs', command], {
			cwd,
			env: { ...env, ...vars },
			encoding: 'utf8',
			timeout: 60000,
			killSignal: 'SIGTERM',
		});
		expect(child.status, child.stderr + child.stdout).toBe(exit);
		return child.stderr + child.stdout;
	}
	const root = `${cwd}/apps/frontend/test-results`;
	const lane = `${root}/artifacts/e2e-lane-desktop-1-of-5`;
	return { cwd, root, lane, cli, put, env };
}

function tree(pid) {
	const children = [];
	try {
		for (const tid of readdirSync(`/proc/${pid}/task`)) {
			const raw = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8');
			for (const child of raw.trim().split(/\s+/u).filter(Boolean).map(Number)) {
				children.push(child, ...tree(child));
			}
		}
	} catch (error) {
		if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
	}
	return children;
}

function alive(pid) {
	try {
		return process.kill(pid, 0);
	} catch (error) {
		if (error.code !== 'ESRCH') throw error;
		return false;
	}
}

// Exercise a browser session outside the package launcher's process group.
async function nested(mode, chromium = false) {
	const { cwd, root, cli, put, env } = tiny();
	const vars = { ...first, SHARD: '2' };
	const external = mode === 'success' || mode === 'failure';
	const ready = `${cwd}/ready`;
	const late = `${cwd}/late`;
	const marker = `${cwd}/term`;
	const acknowledged = `${cwd}/acknowledged`;
	const owner = `CERAUI_CLEANUP_FIXTURE=${cwd}`;
	const temp = `${cwd}/tmp`;
	mkdirSync(temp);
	// Playwright can close its own browser group first. Keep a separate
	// writer session so the wrapper has to collect it independently.
	put(
		'held',
		`#!/usr/bin/env node
		const child=require('node:child_process').spawn(process.execPath,[${JSON.stringify(`${cwd}/writer.cjs`)}],
			{detached:true,stdio:'ignore',env:{CERAUI_CLEANUP_FIXTURE:${JSON.stringify(cwd)}},timeout:20000,killSignal:'SIGKILL'});
		process.on('SIGTERM',()=>{});`,
	);
	put(
		'writer.cjs',
		`
		const fs=require('node:fs');
		process.once('SIGTERM',()=>{
			const next=require('node:child_process').spawn(process.execPath,['-e',
				"process.on('SIGTERM',()=>{});process.send('ready');setTimeout(()=>{},18000)"],
				{detached:true,stdio:['ignore','ignore','ignore','ipc'],env:{},timeout:18000,killSignal:'SIGKILL'});
			fs.writeFileSync(${JSON.stringify(marker)},String(next.pid));
			next.once('message',()=>{
				// The launcher must finish shutdown before publishing lane results.
				fs.writeFileSync(${JSON.stringify(acknowledged)},JSON.stringify({
					published:fs.existsSync(${JSON.stringify(`${root}/artifacts/e2e-lane-desktop-2-of-5/lane.json`)}),
					temporary:fs.readdirSync(${JSON.stringify(temp)}).some(name=>name.startsWith('lane-'))
				}));
			});
		});
		process.on('SIGUSR2',()=>fs.writeFileSync(${JSON.stringify(late)},'late'));
		setTimeout(()=>process.exit(2),20000);
		fs.writeFileSync(${JSON.stringify(`${ready}.tmp`)},String(process.pid));
		fs.renameSync(${JSON.stringify(`${ready}.tmp`)},${JSON.stringify(ready)});`,
	);
	chmodSync(`${cwd}/held`, 0o700);
	const body = external
		? `
		test('orphan',async()=>{
			const wait=new Promise(resolve=>{const w=watch(process.env.HOME,(_,file)=>{
				if(file==='ready'){w.close();resolve()}
			})});
			const proc=spawn(process.env.HOME+'/held',[],{detached:true,stdio:'ignore',env:{PATH:process.env.PATH}});
			proc.unref();
			await wait;
			${mode === 'failure' ? "throw Error('ordinary failure')" : ''}
		});`
		: `
		${chromium ? '' : "test.use({launchOptions:{executablePath:process.env.HOME+'/held'}});"}
		test('browser',async({page})=>{
			await page.goto('about:blank');
			const path=process.env.HOME+'/ready';
			writeFileSync(path+'.tmp',String(process.pid));
			renameSync(path+'.tmp',path);
			await new Promise(resolve=>setTimeout(resolve,20000));
		});`;
	put(
		'apps/frontend/tests/e2e/one.spec.ts',
		`import {test} from '@playwright/test';
		import {writeFileSync,renameSync,watch} from 'node:fs';
		import {spawn} from 'node:child_process';
		test.describe.configure({retries:0});
		${body}`,
	);
	cli('list', vars);
	const argv = ['scripts/ci/run-e2e-lane.mjs', 'run'];
	if (mode === 'deadline') {
		// Keep the genuine deadline handler, shorten only the per-pass budget.
		put(
			'deadline.mjs',
			`const timer=globalThis.setTimeout;
			globalThis.setTimeout=(fn,ms,...args)=>timer(fn,ms===1800000?5000:ms,...args);`,
		);
		argv.unshift('--preload', './deadline.mjs');
	}
	const targets = new Set();
	const marked = [];
	let group;
	let writer;
	let log = '';
	let seen = false;
	const watcher = watch(cwd, (_, file) => {
		if (file !== 'ready' || seen || !existsSync(ready)) return;
		seen = true;
		const pid = json(ready);
		if (!chromium) writer = pid;
		if (chromium) {
			const browsers = tree(pid);
			group = browsers.find((child) => {
				try {
					const stat = readFileSync(`/proc/${child}/stat`, 'utf8');
					return (
						Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) === child &&
						readFileSync(`/proc/${child}/cmdline`, 'utf8').includes('headless-shell')
					);
				} catch (error) {
					if (error.code !== 'ENOENT') throw error;
					return false;
				}
			});
			if (group) process.kill(-group, 'SIGSTOP');
			for (const child of browsers) targets.add(child);
		}
		targets.add(pid);
		for (const child of tree(proc.pid)) targets.add(child);
		// Check only these fixture PIDs. The last detached generation clears
		// its environment and is tracked by the TERM acknowledgement instead.
		for (const child of targets) {
			try {
				if (readFileSync(`/proc/${child}/environ`, 'utf8').split('\0').includes(owner))
					marked.push(child);
			} catch (error) {
				if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error;
			}
		}
		if (!external) {
			writeFileSync(`${root}/remainder-desktop-2-of-5.receipt.json`, '{');
			if (mode !== 'deadline') proc.kill(mode);
		}
	});
	const proc = spawn(process.execPath, argv, {
		cwd,
		env: {
			...env,
			...vars,
			CERAUI_CLEANUP_FIXTURE: cwd,
			TMPDIR: temp,
			PLAYWRIGHT_BROWSERS_PATH:
				process.env.PLAYWRIGHT_BROWSERS_PATH || resolve(homedir(), '.cache/ms-playwright'),
		},
		timeout: 28000,
		killSignal: 'SIGTERM',
	});
	proc.stdin.end();
	for (const stream of [proc.stdout, proc.stderr])
		stream.on('data', (data) => {
			log += data;
		});
	const status = await new Promise((ok, fail) => {
		proc.on('exit', ok);
		proc.on('error', fail);
	}).finally(() => watcher.close());
	if (existsSync(marker)) targets.add(json(marker));
	const leftovers = [...targets].filter(alive);
	try {
		expect(seen, log).toBe(true);
		expect(marked).toContain(chromium ? group : writer);
		expect(marked.filter(alive)).toEqual([]);
		if (chromium) expect(group, log).toBeGreaterThan(1);
		else expect(existsSync(marker), log).toBe(true);
		expect(leftovers, mode).toEqual([]);
		if (!chromium) expect(json(acknowledged)).toEqual({ published: false, temporary: true });
		if (writer) expect(() => process.kill(writer, 'SIGUSR2')).toThrow('ESRCH');
		expect(status, log).toBe(mode === 'success' ? 0 : 1);
		if (!external) expect(log).toContain('timeout or cancellation');
		for (const pid of targets) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
		expect(existsSync(late)).toBe(false);
		expect(
			readdirSync(temp).filter((name) => name.startsWith('playwright') || name.startsWith('lane-')),
		).toEqual([]);
		const receipt = `${root}/remainder-desktop-2-of-5.receipt.json`;
		if (external) expect(json(receipt).status).toBe(mode === 'failure' ? 'failed' : 'passed');
		else {
			expect(existsSync(receipt)).toBe(false);
			expect(
				readdirSync(root).filter((name) => name.startsWith('remainder-desktop-2-of-5')),
			).toEqual([]);
		}
	} finally {
		if (group && alive(group)) process.kill(-group, 'SIGKILL');
		for (const pid of leftovers) if (alive(pid)) process.kill(pid, 'SIGKILL');
	}
}

test('stalled Chromium session is gone at lane exit', () => nested('SIGTERM', true), 40000);
for (const mode of ['SIGINT', 'SIGTERM', 'deadline', 'failure', 'success'])
	test(`detached helper is gone after ${mode}`, () => nested(mode), 40000);

async function cancelAt(fixture, phase, signal) {
	const { cwd, env, root } = fixture;
	const archive = phase === 'integrity' || phase === 'verify';
	const action = phase.endsWith('list') ? 'list' : phase === 'merge' || archive ? 'merge' : 'run';
	let pids = [];
	const ready = `${cwd}/ready`;
	// The verifier captures unzip's stdio. Use an atomic readiness marker
	// rather than racing a timer against the synchronous archive read.
	const watcher = archive
		? watch(cwd, (_, file) => {
				if (file === 'ready' && !pids.length && existsSync(ready)) {
					pids = json(ready);
					proc.kill(signal);
				}
			})
		: null;
	const proc = spawn(process.execPath, ['scripts/ci/run-e2e-lane.mjs', action], {
		cwd,
		env: { ...env, ...first, HOLD_PHASE: phase, PATH: `${cwd}/bin:${env.PATH}` },
		timeout: 25000,
		killSignal: 'SIGTERM',
	});
	const exit = new Promise((ok, fail) => {
		proc.on('error', fail);
		proc.on('exit', ok);
	});
	const closed = new Promise((ok) => proc.on('close', ok));
	let log = '';
	for (const stream of [proc.stdout, proc.stderr])
		stream.on('data', (data) => {
			log += data;
			const match = /phase-ready:(\d+):(\d+)\s/u.exec(log);
			if (match && !pids.length) {
				pids = match.slice(1).map(Number);
				proc.kill(signal);
			}
		});
	const status = await exit.finally(() => watcher?.close());
	const survivors = pids.filter((pid) => {
		try {
			return process.kill(pid, 0);
		} catch (error) {
			if (error.code !== 'ESRCH') throw error;
			return false;
		}
	});
	for (const pid of survivors) {
		try {
			process.kill(pid, 'SIGKILL');
		} catch (error) {
			if (error.code !== 'ESRCH') throw error;
		}
	}
	await closed;
	expect(pids, log).toHaveLength(2);
	expect(survivors, phase).toEqual([]);
	expect(status, log).toBe(1);
	expect(log).toContain('timeout or cancellation');
	expect(existsSync(`${root}/verified/merged.json`)).toBe(phase === 'verify');
	if (!archive) expect(existsSync(`${root}/shadow-desktop-1-of-5.json`)).toBe(false);
}

for (const [phase, signal] of [
	['list', 'SIGTERM'],
	['access-list', 'SIGINT'],
	['native-list', 'SIGTERM'],
	['native', 'SIGINT'],
	['a11y', 'SIGINT'],
	['priority', 'SIGTERM'],
	['remainder', 'SIGTERM'],
	['worker', 'SIGTERM'],
]) {
	test(`cancel ${phase} with ${signal} leaves no Playwright writer or descendant`, async () => {
		const fixture = tiny();
		if (phase === 'worker')
			fixture.put(
				'apps/frontend/tests/e2e/wifi.spec.ts',
				`
			import {test} from '@playwright/test';
			import {spawn} from 'node:child_process';
			test('in flight',async()=>{
				const child=spawn(process.execPath,['-e',"console.log('phase-ready:'+process.ppid+':'+process.pid);setTimeout(()=>{},15000)"],
					{stdio:'inherit',timeout:15000,killSignal:'SIGKILL'});
				await new Promise(resolve=>child.on('exit',resolve));
			});`,
			);
		if (phase.startsWith('native')) fixture.put('scripts/ci/e2e-costs.json', '{}');
		if (!phase.endsWith('list')) fixture.cli('list', first);
		await cancelAt(fixture, phase, signal);
		if (phase.endsWith('list'))
			expect(existsSync(`${fixture.root}/list-desktop-1/input.json`)).toBe(false);
		const files = phase.endsWith('list')
			? readdirSync(`${fixture.root}/list-desktop-1`)
			: readdirSync(fixture.root);
		const partial = files.filter(
			(file) =>
				file.endsWith('.json') &&
				readFileSync(
					`${fixture.root}/${phase.endsWith('list') ? 'list-desktop-1/' : ''}${file}`,
					'utf8',
				) === '{',
		);
		expect(partial).toEqual([]);
	}, 40000);
}

test('cancel merge while the real replay reporter loads', async () => {
	const fixture = tiny();
	const { cli, put, cwd, root } = fixture;
	cli('list', first);
	cli('run', first);
	rmSync(`${root}/shadow-desktop-1-of-5.json`);
	renameSync(`${cwd}/scripts/ci/e2e-reporter.mjs`, `${cwd}/scripts/ci/original.mjs`);
	put(
		'scripts/ci/e2e-reporter.mjs',
		`import '../../apps/frontend/phase.cjs';export {default} from './original.mjs';`,
	);
	await cancelAt(fixture, 'merge', 'SIGINT');
	expect(existsSync(`${cwd}/apps/frontend/playwright-report/index.html`)).toBe(false);
	expect(readdirSync(root).filter((name) => name.startsWith('replay-'))).toEqual([]);
}, 60000);

test('independent discovery, eight real lanes, serial pair, skips, retry and HTML replay', async () => {
	const fixture = tiny();
	const { root, cli, lane, cwd, env, put } = fixture;
	cli('list');
	const expected = json(`${root}/EXPECTED.json`);
	expect(expected.desktop.tests).toHaveLength(7);
	expect(expected.mobile.tests).toHaveLength(7);
	expect(expected.a11y.tests).toHaveLength(1);
	expect(Object.keys(expected.plans)).toHaveLength(8);
	for (const PROJECT of ['desktop', 'mobile']) {
		const total = PROJECT === 'desktop' ? 5 : 3;
		for (let n = 1; n <= total; n++) {
			const vars = { PROJECT, SHARD: String(n), TOTAL_SHARDS: String(total) };
			cli('list', vars);
			cli('run', vars);
		}
	}
	const passes = json(`${lane}/lane.json`).passes;
	expect(passes.map((p) => p.name)).toEqual(['a11y', 'priority', 'remainder']);
	for (const pass of passes) {
		expect(pass.timings.map((t) => t.project)).toEqual(pass.results.map(() => 'desktop'));
	}
	expect(passes[1].results.map((r) => r.titles)).toEqual([
		['pair', 'prepare'],
		['pair', 'consume'],
	]);
	expect(passes[2].results.map((r) => r.titles)).toEqual([['$(false); "data"']]);
	expect(
		json(`${root}/artifacts/e2e-lane-desktop-2-of-5/lane.json`).passes.map((p) => p.name),
	).toEqual(['remainder']);
	const output = cli('merge');
	expect(output).toContain('"tests":15,"retries":2');
	const verified = spawnSync(
		process.execPath,
		['scripts/ci/e2e-receipts.mjs', 'verify', `${root}/verified`, `${root}/EXPECTED.json`],
		{ cwd, env, timeout: 30000, killSignal: 'SIGKILL', encoding: 'utf8' },
	);
	expect(verified.status, verified.stderr).toBe(0);
	expect(JSON.parse(verified.stdout)).toMatchObject({ tests: 15, retries: 2 });
	const results = json(`${root}/verified/merged.json`).results;
	expect(results.filter((r) => r.outcome === 'skipped')).toHaveLength(4);
	expect(results.filter((r) => r.outcome === 'flaky')).toHaveLength(2);
	const html = `${cwd}/apps/frontend/playwright-report/index.html`;
	expect(existsSync(html)).toBe(true);
	put(
		'bin/unzip',
		`#!/usr/bin/env node
const fs=require('node:fs');
const verifying=fs.existsSync('apps/frontend/test-results/verified/merged.json');
if(process.env.HOLD_PHASE===(verifying?'verify':'integrity')){
	const child=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{timeout:15000,killSignal:'SIGKILL'});
	fs.writeFileSync('pending',JSON.stringify([process.pid,child.pid]));
	fs.renameSync('pending','ready');
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);
	process.exitCode=1;
} else {
	const r=require('node:child_process').spawnSync('unzip',process.argv.slice(2),{
		env:{...process.env,PATH:process.env.PATH.split(':').filter(p=>p!==process.cwd()+'/bin').join(':')},stdio:'inherit',timeout:5000,killSignal:'SIGKILL'
	});
	process.exitCode=r.status??1;
}`,
	);
	chmodSync(`${cwd}/bin/unzip`, 0o700);
	for (const phase of ['integrity', 'verify']) {
		rmSync(`${root}/verified`, { recursive: true });
		await cancelAt(fixture, phase, 'SIGTERM');
		rmSync(`${cwd}/ready`);
	}
	rmSync(`${cwd}/bin/unzip`);
	function reject() {
		rmSync(`${root}/verified`, { recursive: true });
		rmSync(html);
		const message = cli('merge', {}, 1);
		expect(existsSync(html)).toBe(true);
		return message;
	}
	const blob = `${lane}/desktop-1-remainder.zip`;
	renameSync(blob, `${root}/hold.zip`);
	expect(reject()).toContain('desktop-1-remainder.zip');
	copyFileSync(`${lane}/desktop-1-priority.zip`, blob);
	expect(reject()).toContain('blob');
	renameSync(`${root}/hold.zip`, blob);
	const receipt = `${lane}/lane.json`;
	const original = json(receipt);
	const altered = structuredClone(original);
	altered.passes[1].exit = 8;
	writeFileSync(receipt, JSON.stringify(altered));
	expect(reject()).toContain('failed child');
	altered.passes[1].exit = 0;
	altered.passes[2].timings[0].start++;
	altered.passes[2].timings[0].end++;
	writeFileSync(receipt, JSON.stringify(altered));
	expect(reject()).toContain('replayed timing');
	altered.passes[2].timings[0].start = 0;
	writeFileSync(receipt, JSON.stringify(altered));
	expect(reject()).toContain('timing');
	writeFileSync(receipt, '{');
	expect(reject()).toContain('JSON');
	writeFileSync(receipt, JSON.stringify(original));
	const copy = `${root}/artifacts/e2e-lane-mobile-1-of-3/desktop-1-remainder.zip`;
	copyFileSync(blob, copy);
	expect(reject()).toContain('EEXIST');
	rmSync(copy);
	renameSync(blob, `${root}/hold.zip`);
	writeFileSync(blob, 'corrupt');
	expect(reject()).toContain('corrupt blob ZIP');
	renameSync(`${root}/hold.zip`, blob);
	rmSync(`${root}/EXPECTED.json`);
	expect(reject()).toContain('EXPECTED.json');
	rmSync(`${root}/verified`, { recursive: true });
	copyFileSync(blob, `${root}/artifacts/e2e-lane-mobile-1-of-3/desktop-1-remainder.zip`);
	expect(cli('merge', {}, 1)).toContain('EEXIST');
}, 180000);

test('both priority and missed failures surface with real start and failure diagnostics', () => {
	const { cli, root, lane } = tiny();
	cli('list', first);
	const log = cli('run', { ...first, FAULT: '1' }, 1);
	expect(log).toContain('priority fault');
	expect(log).toContain('missed fault');
	const report = json(`${root}/shadow-desktop-1-of-5.json`);
	const [access, priority, rest] = json(`${lane}/lane.json`).passes;
	expect([access.status, priority.status, rest.status]).toEqual(['passed', 'failed', 'failed']);
	const hit = priority.results[1].id;
	const miss = rest.results[0].id;
	expect(report.hits).toEqual([
		[hit, 0],
		[hit, 1],
	]);
	expect(report.misses).toEqual([
		[miss, 0],
		[miss, 1],
	]);
	expect(report.firstFailure.id).toBe(hit);
	expect(report.firstRelevant.id).toBe(priority.results[0].id);
	expect(report.firstFailure.step).toBe('priority');
	expect(report.firstFailure.project).toBe('desktop');
	expect(report.passes.map((p) => p.step)).toEqual(['a11y', 'priority', 'remainder']);
	expect(report.passes.every((p) => Number.isFinite(p.startupMs))).toBe(true);
}, 60000);

test('priority failure remains red after a passing remainder', () => {
	const { cli, lane, root } = tiny();
	cli('list', first);
	const log = cli('run', { ...first, FAULT: 'priority' }, 1);
	expect(log).toContain('priority fault');
	const { passes } = json(`${lane}/lane.json`);
	expect(passes.map((p) => [p.name, p.exit, p.status])).toEqual([
		['a11y', 0, 'passed'],
		['priority', 1, 'failed'],
		['remainder', 0, 'passed'],
	]);
	expect(json(`${root}/shadow-desktop-1-of-5.json`).misses).toEqual([]);
}, 30000);

for (const flaky of [false, true]) {
	test(`runtime fail attribution with flaky=${flaky} respects each worker expectation`, () => {
		const { cli, put, root } = tiny();
		const four = 'apps/frontend/tests/e2e/four.spec.ts';
		const vars = { ...first, SHARD: '5', E2E_IMPACT: JSON.stringify([four]) };
		put(
			four,
			`import {test} from '@playwright/test';
			test('known failure',()=>{test.fail(true,'known issue');throw Error('expected')});
			test.fixme('declared fixme',()=>{});
			test('runtime fixme',()=>test.fixme(true,'later'));
			${flaky ? `test('retry',({},info)=>{if(info.retry)test.fail(true,'runtime');throw Error('retry')})` : ''}`,
		);
		cli('list', vars);
		cli('run', vars);
		const report = json(`${root}/shadow-desktop-5-of-5.json`);
		const { results } = json(`${root}/artifacts/e2e-lane-desktop-5-of-5/lane.json`).passes[0];
		const [known, declared, runtime, retry] = results;
		expect(known.expectedStatus).toBe('passed');
		expect(known.outcome).toBe('expected');
		expect(known.attempts[0].status).toBe('failed');
		expect(declared.attempts[0].reason).toBeNull();
		expect(runtime.attempts[0].reason).toBe('later');
		const failures = flaky ? [[retry.id, 0]] : [];
		expect(report.failures).toEqual(failures);
		expect(report.hits).toEqual(failures);
		expect(report.misses).toEqual([]);
		if (flaky)
			expect(report.firstFailure).toMatchObject({ id: retry.id, retry: 0, step: 'priority' });
		else expect(report.firstFailure).toBeNull();
	}, 30000);
}

for (const fault of ['collision', 'corrupt', 'invalid stream']) {
	test(`partial HTML survives ${fault} with a fresh independent reference`, () => {
		const { cli, lane, cwd, root } = tiny();
		cli('list');
		cli('list', first);
		cli('run', first);
		const file = 'desktop-1-remainder.zip';
		const path = `${lane}/${file}`;
		if (fault === 'collision') {
			const second = `${root}/artifacts/e2e-lane-desktop-2-of-5`;
			mkdirSync(second);
			copyFileSync(path, `${second}/${file}`);
		} else if (fault === 'corrupt') writeFileSync(path, 'not a zip');
		else {
			rmSync(path);
			writeFileSync(`${cwd}/report.jsonl`, 'invalid stream');
			const zip = spawnSync('zip', ['-q', path, 'report.jsonl'], {
				cwd,
				timeout: 5000,
				killSignal: 'SIGKILL',
			});
			expect(zip.status).toBe(0);
		}
		const log = cli('merge', {}, 1);
		expect(existsSync(`${cwd}/apps/frontend/playwright-report/index.html`), log).toBe(true);
		const diagnostic = json(`${root}/verified/diagnostic.json`);
		expect(diagnostic.rejected.map((entry) => entry.file)).toContain(file);
		expect(diagnostic.included.sort()).toEqual(['desktop-1-a11y.zip', 'desktop-1-priority.zip']);
		expect(
			json(`${root}/verified/merged.json`)
				.results.map((t) => t.titles.at(-1))
				.sort(),
		).toEqual(['axe @a11y', 'consume', 'prepare']);
	}, 60000);
}

test('runtime unexpected pass is a failure and broad predictions receive no credit', () => {
	const { cli, put, root } = tiny();
	const vars = { ...first, SHARD: '5', E2E_IMPACT: 'null' };
	put(
		'apps/frontend/tests/e2e/four.spec.ts',
		`import {test} from '@playwright/test';
		test('unexpected pass',()=>test.fail(true,'known issue'))`,
	);
	cli('list', vars);
	cli('run', vars, 1);
	const report = json(`${root}/shadow-desktop-5-of-5.json`);
	expect(report.firstFailure).toMatchObject({
		expectedStatus: 'failed',
		status: 'passed',
		retry: 0,
	});
	expect(report.failures).toEqual([
		[report.firstFailure.id, 0],
		[report.firstFailure.id, 1],
	]);
	expect(report.hits).toEqual([]);
	expect(report.misses).toEqual([]);
}, 30000);

test('native fallback lists and executes only its Playwright shard', () => {
	const { cli, put, root, cwd } = tiny();
	put('scripts/ci/e2e-costs.json', '{}');
	const vars = { PROJECT: 'mobile', SHARD: '2', TOTAL_SHARDS: '3' };
	cli('list', vars);
	// Reapplying the listed IDs could hide a disabled native shard filter.
	// Observe the hook on the reporter Playwright actually constructs.
	renameSync(`${cwd}/scripts/ci/e2e-reporter.mjs`, `${cwd}/scripts/ci/original.mjs`);
	put(
		'scripts/ci/e2e-reporter.mjs',
		`import Reporter from './original.mjs';
		export default class extends Reporter {
			constructor(){super();if(this.preprocess)throw Error('native hook installed')}
		}`,
	);
	expect(cli('run', { ...vars, GITHUB_RUN_ID: '999' }, 1)).toContain('stale run');
	cli('run', vars);
	const lane = json(`${root}/artifacts/e2e-lane-mobile-2-of-3/lane.json`);
	expect(lane.passes.map((p) => p.name)).toEqual(['native']);
	const ids = `${cwd}/native.json`;
	const control = spawnSync(
		'node',
		[
			'node_modules/@playwright/test/cli.js',
			'test',
			'--list',
			'--grep-invert',
			'@visual|@a11y|@gallery|@premigration-upgrade',
			'--project=mobile',
			'--shard=2/3',
			`--reporter=${cwd}/scripts/ci/e2e-receipts.mjs`,
		],
		{
			cwd: `${cwd}/apps/frontend`,
			env: { ...process.env, CERAUI_LIST_FILE: ids },
			timeout: 30000,
			killSignal: 'SIGKILL',
		},
	);
	expect(control.status).toBe(0);
	expect(lane.passes[0].results.map((t) => t.id).sort()).toEqual(
		json(ids)
			.map((t) => t.id)
			.sort(),
	);
	expect(json(`${root}/shadow-mobile-2-of-3.json`).reason).toBe('invalid');
}, 60000);

test('serial retry retains the workerless skip followed by actual execution', () => {
	const { cli, lane, root } = tiny();
	cli('list', first);
	cli('run', { ...first, RETRY_PAIR: '1' });
	const pair = json(`${lane}/lane.json`).passes[1].results;
	expect(pair[0].outcome).toBe('flaky');
	expect(pair[1].outcome).toBe('expected');
	expect(pair[1].attempts).toEqual([
		{ retry: 0, started: true, ended: true, status: 'skipped', reason: null },
		{ retry: 1, started: true, ended: true, status: 'passed', reason: null },
	]);
	// Replay after accessibility, which offsets worker indexes. This is only
	// one lane, so the independent full-matrix gate must still reject it.
	expect(cli('merge', {}, 1)).toContain('EXPECTED.json');
	const replay = json(`${root}/verified/merged.json`);
	expect(replay.results.find((t) => t.id === pair[1].id)).toEqual(pair[1]);
}, 30000);

test('matrix and stale inputs fail before execution', () => {
	const { cli, root } = tiny();
	for (const delta of [
		{ PROJECT: '../mobile' },
		{ SHARD: '01' },
		{ SHARD: '0' },
		{ SHARD: '6' },
		{ PROJECT: 'mobile', SHARD: '4', TOTAL_SHARDS: '3' },
		{ TOTAL_SHARDS: '3' },
	])
		expect(cli('list', { ...first, ...delta }, 1)).toContain('matrix');
	cli('list', first);
	for (const delta of [
		{ GITHUB_SHA: 'c'.repeat(40) },
		{ GITHUB_RUN_ATTEMPT: '3' },
		{ E2E_IMPACT: 'null' },
	])
		expect(cli('run', { ...first, ...delta }, 1)).toContain('stale');
	expect(existsSync(`${root}/artifacts`)).toBe(false);
}, 30000);

test('seed or catalog loss stops discovery before a reference is created', () => {
	const { cli, put, root } = tiny();
	for (const path of [
		'apps/backend/config.json',
		'apps/backend/auth_tokens.json',
		'apps/backend/.e2e-auth-token',
		'packages/i18n/generated/eager.js',
	]) {
		put(path, '');
		expect(cli('list', {}, 1)).toContain(`missing seed: ${path}`);
		put(path, 'fixture');
	}
	expect(existsSync(`${root}/EXPECTED.json`)).toBe(false);
});

test('a swallowed reporter exception cannot pass with a green Playwright exit', () => {
	const { cli, put } = tiny();
	const vars = { ...first, SHARD: '2', E2E_IMPACT: 'null' };
	cli('list', vars);
	put(
		'scripts/ci/e2e-reporter.mjs',
		`export default class {onEnd(){throw Error('receipt crash')}}`,
	);
	const output = cli('run', vars, 1);
	expect(output).toContain('receipt crash');
	expect(output).toContain('ENOENT');
}, 30000);

test('all-priority pass retains a failing child exit despite passing terminal results', () => {
	const { cli, put, root } = tiny();
	const vars = { ...first, SHARD: '2', E2E_IMPACT: '["apps/frontend/tests/e2e/one.spec.ts"]' };
	cli('list', vars);
	put(
		'apps/frontend/package.json',
		JSON.stringify({
			name: 'frontend',
			scripts: {
				'test:e2e': 'node wrap.cjs',
			},
		}),
	);
	put(
		'apps/frontend/wrap.cjs',
		`const r=require('node:child_process').spawnSync(process.execPath,
		['node_modules/@playwright/test/cli.js','test','--grep-invert','@gallery',...process.argv.slice(2)],
		{stdio:'inherit',timeout:20000,killSignal:'SIGKILL'}); process.exitCode=r.status===0?8:9`,
	);
	cli('run', vars, 1);
	const { passes } = json(`${root}/artifacts/e2e-lane-desktop-2-of-5/lane.json`);
	expect(passes.map((p) => [p.name, p.status, p.exit !== 0])).toEqual([
		['priority', 'passed', true],
	]);
	const report = json(`${root}/shadow-desktop-2-of-5.json`);
	expect(report.hits).toEqual([[passes[0].results[0].id, 0]]);
}, 30000);

test('stale pass output cannot impersonate a missing reporter', () => {
	const { cli, put, root } = tiny();
	const vars = { ...first, SHARD: '3' };
	cli('list', vars);
	writeFileSync(`${root}/remainder-desktop-3-of-5.receipt.json`, '{}');
	put('apps/frontend/package.json', '{"name":"frontend","scripts":{"test:e2e":"true"}}');
	expect(cli('run', vars, 1)).toContain('stale pass');
}, 30000);

test('cancellation after worker readiness stops a hung process group', async () => {
	const { cli, put, cwd, env } = tiny();
	const vars = { ...first, SHARD: '4' };
	cli('list', vars);
	put('apps/frontend/package.json', '{"name":"frontend","scripts":{"test:e2e":"node hang.cjs"}}');
	put(
		'apps/frontend/hang.cjs',
		`console.log('worker-ready:'+process.pid);setInterval(()=>{},60000)`,
	);
	const proc = spawn(process.execPath, ['scripts/ci/run-e2e-lane.mjs', 'run'], {
		cwd,
		env: { ...env, ...vars },
		timeout: 15000,
		killSignal: 'SIGTERM',
	});
	let log = '';
	let pid;
	const result = new Promise((ok, fail) => {
		proc.on('error', fail);
		proc.on('close', ok);
	});
	for (const stream of [proc.stdout, proc.stderr])
		stream.on('data', (bytes) => {
			log += bytes;
			const match = /worker-ready:(\d+)\s/u.exec(log);
			if (match && !pid) {
				pid = Number(match[1]);
				proc.kill('SIGTERM');
			}
		});
	expect(await result, log).toBe(1);
	expect(log).toContain('timeout or cancellation');
	expect(pid).toBeGreaterThan(1);
	expect(() => process.kill(pid, 0)).toThrow('ESRCH');
}, 30000);
