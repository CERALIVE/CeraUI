import { describe, expect, onTestFinished, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { file, Glob, YAML } from 'bun';
import { globSync } from 'glob';
import { parseAst } from 'rolldown/parseAst';

import { assertBuildCheckContract, assertBuildCheckGraph } from './build-check-contract.mjs';

const workflowUrl = new URL('../../.github/workflows/build-check.yml', import.meta.url);
const caller = await file(workflowUrl).text();
const shared = await file(new URL('shared-tests.yml', workflowUrl)).text();
// Keep comments and whitespace for the source-level mutation tests.
const workflowSource = `${caller}\n${shared.split('\njobs:\n')[1]}`;
test('client runtime changes require visual coverage but client docs alone do not', () => {
	const { steps, outputs } = YAML.parse(caller).jobs.changes;
	const rules = (id) =>
		YAML.parse(steps.find((step) => step.id === (id === 'code' ? 'filter' : id)).with.filters)[id];
	expect(outputs.visual).toBe(
		expression("steps.filter.outputs.code == 'true' && steps.visual.outputs.visual == 'true'"),
	);
	const visual = (path) =>
		rules('code').every((pattern) => new Glob(pattern).match(path)) &&
		rules('visual').some((pattern) => new Glob(pattern).match(path));
	expect(visual('packages/cerastream/src/constants.ts')).toBe(true);
	expect(visual('packages/cerastream/README.md')).toBe(false);
});

const repoRoot = new URL('../../', import.meta.url).pathname;

test('federation publication enforces gzip budgets after building and before signing or upload', async () => {
	const workflow = YAML.parse(
		await file(new URL('../../.github/workflows/publish-release.yml', import.meta.url)).text(),
	);
	const steps = workflow.jobs['publish-federation'].steps;
	const build = steps.findIndex((step) => step.run === 'bun run build:federation');
	const gate = steps.findIndex(
		(step) => step.run === 'bun scripts/ci/bundle-report.mjs --federation-only',
	);
	const sign = steps.findIndex((step) => step.run === 'bun run sign:federation');
	const upload = steps.findIndex((step) => step.run?.includes('publish-federation-immutable.sh'));
	expect(build).toBeGreaterThanOrEqual(0);
	expect(gate).toBeGreaterThan(build);
	expect(sign).toBeGreaterThan(gate);
	expect(upload).toBeGreaterThan(gate);
	expect(steps[gate]['working-directory']).toBe('CeraUI');
	expect(steps[gate].if).toBeUndefined();
	expect(steps[gate]['continue-on-error']).toBeUndefined();
});

// The backend suite compares against historical commits; the frontend suite runs
// the last handler before `config_clear` from one (old-tab-config-clear.test.ts).
for (const [filename, suite, command] of [
	['build-check.yml', 'backend', 'bun run --filter backend test'],
	['publish-release.yml', 'backend', 'bun run --filter backend test'],
	['build-check.yml', 'frontend', 'bun run --filter frontend test:ci-shard'],
	['publish-release.yml', 'frontend', 'bun run --filter frontend test:ci-shard'],
	['publish-deb.yml', 'workspace', 'bun run test'],
]) {
	test(`${filename} supplies full history to every ${suite} unit-test job`, async () => {
		const source = await file(
			new URL(`../../.github/workflows/${filename}`, import.meta.url),
		).text();
		const workflow = YAML.parse(source);
		const call =
			workflow.jobs[filename === 'build-check.yml' ? 'shared-tests' : 'release-package-contracts'];
		if (filename !== 'publish-deb.yml') {
			expect(call.uses).toBe('./.github/workflows/shared-tests.yml');
			Object.assign(workflow.jobs, YAML.parse(shared).jobs);
		}
		const jobs = Object.values(workflow.jobs).filter((job) =>
			job.steps?.some((step) => String(step.run ?? '').includes(command)),
		);
		expect(jobs.length).toBeGreaterThan(0);
		for (const job of jobs) {
			const checkouts = job.steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
			expect(checkouts).toHaveLength(1);
			expect(checkouts[0].with?.['fetch-depth']).toBe(0);
		}
	});
}

test('every Bun runner in every workflow matches the workspace runtime pin', async () => {
	// Given the workspace runtime and every job in every workflow
	const { packageManager } = await file(new URL('../../package.json', import.meta.url)).json();
	const workflows = globSync('.github/workflows/*.yml', { cwd: repoRoot, absolute: true }).map(
		(path) => YAML.parse(readFileSync(path, 'utf8')),
	);
	// When provisioning steps are selected across all shard, report and release jobs
	const steps = workflows.flatMap(({ jobs }) =>
		Object.values(jobs).flatMap((job) => job.steps ?? []),
	);
	const bunSteps = steps.filter((step) => step.uses?.startsWith('oven-sh/setup-bun@'));
	// Then no newly introduced job can silently retain an older runtime
	expect(bunSteps.length).toBeGreaterThan(0);
	for (const step of bunSteps)
		expect(String(step.with['bun-version'])).toBe(packageManager.slice(4));
});

test('every job that lints also pins Node, which checks the Svelte files', async () => {
	const workflows = globSync('.github/workflows/*.yml', { cwd: repoRoot, absolute: true }).map(
		(path) => YAML.parse(readFileSync(path, 'utf8')),
	);
	const linting = workflows
		.flatMap(({ jobs }) => Object.values(jobs))
		.filter((job) => job.steps?.some((step) => step.run?.includes('bun run lint')));
	expect(linting.length).toBeGreaterThan(0);
	for (const { steps } of linting)
		expect(steps.find((step) => step.uses?.startsWith('actions/setup-node@'))?.with).toEqual({
			'node-version': expression('env.NODE_VERSION'),
		});
});

function staticStringValue(node) {
	if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined;
	if (node.type === 'ParenthesizedExpression') return staticStringValue(node.expression);
	if (node.type === 'BinaryExpression' && node.operator === '+') {
		const left = staticStringValue(node.left);
		const right = staticStringValue(node.right);
		return left === undefined || right === undefined ? undefined : left + right;
	}
	if (node.type === 'TemplateLiteral') {
		let value = node.quasis[0].value.cooked;
		for (const [index, part] of node.expressions.entries()) {
			const expression = staticStringValue(part);
			if (expression === undefined) return undefined;
			value += expression + node.quasis[index + 1].value.cooked;
		}
		return value;
	}
	return undefined;
}

function runtimeSourceReferenceLines(path, source) {
	const lines = new Set();
	function visit(node) {
		const value = staticStringValue(node);
		// A tagged template may hold an escape with no cooked form; its raw text still names the path.
		const dynamicTemplatePrefix =
			node.type === 'TemplateLiteral' &&
			(node.quasis[0].value.cooked ?? node.quasis[0].value.raw).startsWith('/src/');
		if (value?.startsWith('/src/') || dynamicTemplatePrefix) {
			lines.add(source.slice(0, node.start).split('\n').length);
		}
		for (const child of Object.values(node).flat()) {
			if (typeof child?.type === 'string') visit(child);
		}
	}
	visit(parseAst(source, { lang: path.endsWith('.tsx') ? 'tsx' : 'ts' }, path));
	return [...lines].sort((left, right) => left - right);
}

const e2eSourceDependencies = globSync('apps/frontend/tests/e2e/**/*.{ts,tsx}', {
	cwd: repoRoot,
	absolute: true,
}).flatMap((path) =>
	runtimeSourceReferenceLines(path, readFileSync(path, 'utf8')).map(
		(lineNumber) => `${path.slice(repoRoot.length)}:${lineNumber}`,
	),
);
const expression = (body) => `${'$' + '{{'} ${body} }}`;
const matrixProject = expression('matrix.project');
const matrixShard = expression('matrix.shard');
const matrixTotal = expression('matrix.total');
const shellVar = (name) => `${'$' + '{'}${name}}`;
const uniqueBlobName = `e2e-lane-${matrixProject}-${matrixShard}-of-${matrixTotal}`;
const browserCacheKey = `${expression('runner.os')}-ms-playwright-v2-${expression(
	'steps.playwright-version.outputs.version',
)}`;
const srtlaRuntimeUrl =
	'https://github.com/CERALIVE/srtla-send-rs/releases/download/v4.2.0/srtla_4.2.0_amd64.deb';
const srtlaRuntimeSha256 = 'ec6ed389cf80c472dd1ebf3d8fd820c3bd1517517d54fbf24420322a7affd14f';
const srtlaDriftedUrl =
	'https://github.com/CERALIVE/srtla-send-rs/releases/latest/download/srtla_amd64.deb';
// `setup-e2e` and `test-be` each fetch the pinned runtime, so every mutation
// aimed at the shared prepare plan has TWO sites to rewrite. Mutating only one
// would leave the other pinned and the gate would pass for the wrong reason.
const SRTLA_PREPARE_LANES = 2;
// `chmod +x "$runtime_bin"` appears in both the e2e activate step and the backend
// export step. Anchoring on the line that follows it in the activate step is what
// keeps these mutations aimed at the lane their expected error names.
const activateChmodSuccessor = '          echo "$runtime_dir" >> "$GITHUB_PATH"';

function replaceExactly(source, before, after, expectedCount = 1) {
	const count = source.split(before).length - 1;
	expect(count).toBe(expectedCount);
	return source.split(before).join(after);
}

const catalogGenerationStep = [
	'      - name: Generate source component catalogs',
	'        working-directory: CeraUI',
	'        run: bun run --filter @ceraui/i18n generate:i18n',
	'',
].join('\n');

const packageId = 'package-contracts';
const releaseGate = (steps) => steps.find((step) => step.name === 'Release/package contract gate');
const sharedResult = `shared-tests=${expression("needs['shared-tests'].result")}`;

test('missing Chrome blocks desktop WebCodecs before server startup but not mobile', () => {
	const steps = YAML.parse(caller).jobs['test-e2e'].steps;
	const { run } = steps.find((step) => step.name === 'Start E2E servers');
	const boundary = run.indexOf('mkdir -p apps/frontend/test-results');
	expect(boundary).toBeGreaterThan(0);
	const preflight = (project) =>
		spawnSync('/bin/bash', ['-e', '-c', run.slice(0, boundary)], {
			env: { PROJECT: project, PATH: '/nonexistent' },
			encoding: 'utf8',
			timeout: 5000,
		});
	const desktop = preflight('desktop');
	expect(desktop.status).toBe(1);
	expect(desktop.stdout).toContain('::error::Desktop WebCodecs requires Google Chrome stable');
	expect(preflight('mobile').status).toBe(0);
});

test('functional CI keeps four workers in the actual Playwright configuration', () => {
	// Importing the config would write backend state in the developer's checkout.
	const path = `${repoRoot}apps/frontend/playwright.config.ts`;
	const source = readFileSync(path, 'utf8');
	const { body } = parseAst(source, { lang: 'ts' }, path);
	const exported = body.find((node) => node.type === 'ExportDefaultDeclaration');
	const config = exported.declaration.arguments[0];
	const workers = config.properties.filter((p) => p.key?.name === 'workers');
	expect(workers.map(({ value }) => source.slice(value.start, value.end))).toEqual([
		'process.env.CI ? 4 : 1',
	]);
});

for (const [label, paths, count, expected] of [
	['literal filename', ['$(false);\nsecond=bad'], '1', ['$(false);\nsecond=bad']],
	['truncated list', ['wifi.ts'], '2', null],
	['oversize list', ['a'.repeat(32768)], '1', null],
]) {
	test(`impact shell emits one bounded output for ${label}`, () => {
		const step = YAML.parse(workflowSource).jobs.changes.steps.find((s) => s.id === 'impact');
		const dir = mkdtempSync(`${tmpdir()}/impact-contract-`);
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const output = `${dir}/output`;
		const run = spawnSync('bash', ['-e', '-c', step.run], {
			cwd: repoRoot,
			env: {
				PATH: process.env.PATH,
				GITHUB_EVENT_NAME: 'pull_request',
				GITHUB_OUTPUT: output,
				E2E_PATHS: JSON.stringify(paths),
				E2E_CHANGED_COUNT: count,
			},
			encoding: 'utf8',
			timeout: 5000,
		});
		expect(run.status, run.stderr).toBe(0);
		expect(readFileSync(output, 'utf8')).toBe(`paths=${JSON.stringify(expected)}\n`);
	});
}

for (const [id, fault] of [
	['desktop-1', 'none'],
	['mobile-1', 'none'],
	['desktop-2', 'none'],
	['desktop-2', 'digest'],
	['mobile-1', 'census'],
	['desktop-1', 'late accessibility'],
	['desktop-1', 'duplicate accessibility'],
	['mobile-1', 'wrong accessibility lane'],
]) {
	test(`lane preflight ${id}: ${fault}`, () => {
		const [project, shard] = id.split('-');
		const passes = [{ name: 'remainder' }];
		if (id === 'desktop-1' || fault === 'wrong accessibility lane')
			passes.unshift({ name: 'a11y' });
		if (fault === 'late accessibility') passes.reverse();
		if (fault === 'duplicate accessibility') passes.push({ name: 'a11y' });
		const reference = {
			[project]: { censusDigest: 'a'.repeat(64) },
			a11y: { censusDigest: 'b'.repeat(64) },
			plans: { [id]: { passes, planDigest: 'c'.repeat(64) } },
		};
		const lane = structuredClone(reference);
		if (id !== 'desktop-1') lane.a11y = undefined;
		if (fault === 'digest') lane.plans[id].planDigest = 'd'.repeat(64);
		if (fault === 'census') lane[project].censusDigest = 'e'.repeat(64);
		const cwd = mkdtempSync(`${tmpdir()}/lane-contract-`);
		try {
			const root = `${cwd}/apps/frontend/test-results`;
			mkdirSync(`${root}/reference`, { recursive: true });
			mkdirSync(`${root}/list-${id}`);
			writeFileSync(`${root}/reference/EXPECTED.json`, JSON.stringify(reference));
			writeFileSync(`${root}/list-${id}/input.json`, JSON.stringify(lane));
			const run = spawnSync(
				process.execPath,
				[`${repoRoot}scripts/ci/build-check-contract.mjs`, '--lane'],
				{
					cwd,
					env: { PROJECT: project, SHARD: shard },
					encoding: 'utf8',
					timeout: 5000,
				},
			);
			expect(run.status, run.stderr).toBe(fault === 'none' ? 0 : 1);
			if (fault !== 'none') expect(run.stderr).toContain(`Census or plan mismatch: ${id}`);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
}

for (const id of ['setup-e2e', 'test-e2e', 'merge-e2e-reports']) {
	for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
		test(`code summary handles ${id}=${result}`, () => {
			const step = YAML.parse(workflowSource).jobs.test.steps[0];
			const results = step.env.RESULTS.replaceAll(
				/([\w-]+)=\$\{\{ needs[^}]+\.result \}\}/gu,
				(_, job) => `${job}=${job === id ? result : 'success'}`,
			);
			const run = spawnSync('bash', ['-e', '-c', step.run], {
				env: { CODE_CHANGED: 'true', VISUAL_CHANGED: 'true', RESULTS: results },
				encoding: 'utf8',
				timeout: 5000,
			});
			expect(run.status, run.stdout + run.stderr).toBe(result === 'success' ? 0 : 1);
			expect(run.stdout).toContain(`${id}=${result}`);
		});
	}
	for (const [label, edit, error] of [
		[
			'wrong impact name',
			(job) => {
				job.env.IMPACT = job.env.E2E_IMPACT;
				job.env.E2E_IMPACT = undefined;
			},
			`${id} env`,
		],
		[
			'missing census transfer',
			(job) => {
				job.steps = job.steps.filter((s) => !s.with?.name?.startsWith('e2e-expected-'));
			},
			id,
		],
		['ignored job failure', (job) => (job['continue-on-error'] = true), id],
		[
			'missing summary dependency',
			(_, summary) => summary.needs.splice(summary.needs.indexOf(id), 1),
			'test.needs',
		],
		[
			'missing summary result',
			(_, summary) => {
				const env = summary.steps[0].env;
				env.RESULTS = replaceExactly(
					env.RESULTS,
					`${id}=${expression(`needs['${id}'].result`)} `,
					'',
				);
			},
			'test summary results',
		],
	]) {
		test(`${id} rejects ${label}`, () => {
			const workflow = YAML.parse(workflowSource);
			edit(workflow.jobs[id], workflow.jobs.test);
			expect(() => assertBuildCheckGraph(workflow)).toThrow(error);
		});
	}
}

for (const [id, command] of [
	['changes', 'bun scripts/ci/e2e-plan.mjs impact'],
	['setup-e2e', 'bun scripts/ci/run-e2e-lane.mjs list'],
	['test-e2e', 'bun scripts/ci/run-e2e-lane.mjs list'],
	['test-e2e', 'bun scripts/ci/run-e2e-lane.mjs run'],
	['merge-e2e-reports', 'bun scripts/ci/run-e2e-lane.mjs merge'],
]) {
	test(`${id} requires exactly one ${command}`, () => {
		const workflow = YAML.parse(workflowSource);
		const steps = workflow.jobs[id].steps;
		const matches = steps.filter((step) => step.run?.includes(command));
		expect(matches).toHaveLength(1);
		const index = steps.indexOf(matches[0]);
		for (const change of [
			{ run: `echo ${command}` },
			{ if: expression('false') },
			{ shell: 'echo {0}' },
		]) {
			steps[index] = { ...matches[0], ...change };
			expect(() => assertBuildCheckGraph(workflow)).toThrow(id);
		}
		steps.splice(index, 1);
		expect(() => assertBuildCheckGraph(workflow)).toThrow(id);
	});
}

for (const [name, edit, error] of [
	[
		'duplicate guardrails Node setup',
		(jobs) => jobs.guardrails.steps.splice(8, 0, jobs.guardrails.steps[8]),
		'guardrails step count',
	],
	[
		'flattened lane artifacts',
		(jobs) => (jobs['merge-e2e-reports'].steps[5].with['merge-multiple'] = true),
		'merge-e2e-reports verification',
	],
	[
		'missing lane download',
		(jobs) => jobs['merge-e2e-reports'].steps.splice(5, 1),
		'merge-e2e-reports verification',
	],
	['missing plan check', (jobs) => jobs['test-e2e'].steps.splice(16, 1), 'test-e2e execution'],
	[
		'discovery after server startup',
		(jobs) => {
			const steps = jobs['test-e2e'].steps;
			steps.splice(17, 0, ...steps.splice(15, 1));
		},
		'test-e2e execution',
	],
	[
		'accessibility only on one workflow leg instead of all functional passes',
		(jobs) =>
			(jobs['test-e2e'].steps[18].if = expression(
				"matrix.project == 'desktop' && matrix.shard == 1",
			)),
		'test-e2e execution',
	],
	['wrong shard', (jobs) => (jobs['test-e2e'].env.SHARD = '1'), 'test-e2e env'],
	[
		'wrong install filter',
		(jobs) => (jobs.guardrails.steps.at(-3).run = 'true'),
		'guardrails browser prerequisites',
	],
	[
		'impact shell interpolation',
		(jobs) => (jobs.changes.steps.at(-1).run += expression('steps.visual.outputs.all_files')),
		'changes steps',
	],
	['missing package job', (jobs) => delete jobs[packageId], 'package-contracts must be an object'],
	[
		'wrong package scope',
		(jobs) => (jobs[packageId].if = expression('false')),
		'package-contracts change gate',
	],
	[
		'serialized packaging',
		(jobs) => (jobs[packageId].needs = ['changes', 'test-be']),
		'package-contracts.needs',
	],
	[
		'serialized backend',
		(jobs) => (jobs['test-be'].needs = ['changes', packageId]),
		'test-be.needs',
	],
	['wrong Node pin', (_jobs, root) => (root.env.NODE_VERSION = '24'), 'Build Check Node pin'],
	[
		'workflow shell override',
		(_jobs, root) => (root.defaults = { run: { shell: 'echo {0}' } }),
		'Build Check defaults',
	],
	[
		'summary shell override',
		(jobs) => (jobs.test.defaults = { run: { shell: 'echo {0}' } }),
		'test summary defaults',
	],
	[
		'optional summary',
		(jobs) => (jobs.test['continue-on-error'] = true),
		'test job failure policy',
	],
	[
		'wrong runner',
		(jobs) => (jobs[packageId]['runs-on'] = 'windows-latest'),
		'package-contracts runner',
	],
	[
		'optional packaging',
		(jobs) => (jobs[packageId]['continue-on-error'] = true),
		'package-contracts failure policy',
	],
	[
		'overridden package shell',
		(jobs) => (jobs[packageId].defaults = { run: { shell: 'echo {0}' } }),
		'package-contracts defaults',
	],
	[
		'ignored summary failure',
		(jobs) => (jobs.test.steps[0]['continue-on-error'] = true),
		'test summary failure policy',
	],
	[
		'conditional summary',
		(jobs) => (jobs.test.steps[0].if = expression('false')),
		'test summary step condition',
	],
	['echoed summary', (jobs) => (jobs.test.steps[0].shell = 'echo {0}'), 'test summary shell'],
	['missing backend install', (jobs) => jobs['test-be'].steps.splice(4, 1), 'test-be setup'],
	[
		'backend gem cache',
		(jobs) => jobs['test-be'].steps.push(jobs[packageId].steps[4]),
		'test-be must not run packaging',
	],
	[
		'backend Ruby install',
		(jobs) => jobs['test-be'].steps.push(jobs[packageId].steps[5]),
		'test-be must not run packaging',
	],
	[
		'backend package gate',
		(jobs) => jobs['test-be'].steps.push(releaseGate(jobs[packageId].steps)),
		'test-be must not run packaging',
	],
	[
		'missing shared dependency',
		(jobs) => (jobs.test.needs = jobs.test.needs.filter((id) => id !== 'shared-tests')),
		'test.needs must equal',
	],
	[
		'missing live client result',
		(jobs) => {
			const env = jobs.test.steps[0].env;
			env.RESULTS = replaceExactly(
				env.RESULTS,
				`cerastream-client-live=${expression("needs['cerastream-client-live'].result")} `,
				'',
			);
		},
		'test summary results',
	],
	[
		'missing shared result',
		(jobs) => {
			const env = jobs.test.steps[0].env;
			env.RESULTS = replaceExactly(env.RESULTS, `${sharedResult} `, '');
		},
		'test summary results',
	],
	[
		'duplicate shared result',
		(jobs) => (jobs.test.steps[0].env.RESULTS += ` ${sharedResult}`),
		'test summary results',
	],
]) {
	test(`workflow rejects ${name}`, () => {
		const workflow = YAML.parse(workflowSource);
		edit(workflow.jobs, workflow);
		expect(() => assertBuildCheckGraph(workflow)).toThrow(error);
	});
}

for (const [name, edit] of [
	['shallow history', (steps) => (steps[0].with['fetch-depth'] = 1)],
	['missing gem cache', (steps) => steps.splice(4, 1)],
	['missing FPM install', (steps) => steps.splice(5, 1)],
	['unlocked dependencies', (steps) => (steps[6].run = 'bun install')],
	['missing command', (steps) => steps.splice(steps.indexOf(releaseGate(steps)), 1)],
	[
		'echoed command',
		(steps) => (releaseGate(steps).run = 'echo bun run test:release-package-contracts'),
	],
	['conditional gate', (steps) => (releaseGate(steps).if = expression('false'))],
	['ignored failure', (steps) => (releaseGate(steps)['continue-on-error'] = true)],
]) {
	test(`package-contracts rejects ${name}`, () => {
		const workflow = YAML.parse(workflowSource);
		edit(workflow.jobs[packageId].steps);
		expect(() => assertBuildCheckGraph(workflow)).toThrow('package-contracts.steps');
	});
}

test('ARM64 package proof follows the unconditional release gate on PRs only', () => {
	const workflow = YAML.parse(workflowSource);
	const { steps } = workflow.jobs[packageId];
	const gate = releaseGate(steps);
	expect(gate).toBeDefined();
	expect(gate.if).toBeUndefined();
	expect(steps[steps.indexOf(gate) + 1].name).toBe('ARM64 package proof');
	expect(() => assertBuildCheckGraph(workflow)).not.toThrow();
});

for (const [name, edit] of [
	['missing proof', (steps, index) => steps.splice(index, 1)],
	['disabled proof', (steps, index) => (steps[index].if = expression('false'))],
	['echoed command', (steps, index) => (steps[index].run = `echo ${steps[index].run}`)],
	['ignored proof failure', (steps, index) => (steps[index]['continue-on-error'] = true)],
]) {
	test(`ARM64 package proof rejects ${name}`, () => {
		const workflow = YAML.parse(workflowSource);
		const { steps } = workflow.jobs[packageId];
		const index = steps.findIndex((step) => step.name === 'ARM64 package proof');
		expect(index).toBeGreaterThanOrEqual(0);
		edit(steps, index);
		expect(() => assertBuildCheckGraph(workflow)).toThrow('package-contracts.steps');
	});
}

function runPackageProofFixture(indexCommand) {
	const dir = mkdtempSync(`${tmpdir()}/arm64-package-`);
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const fixture = `
		bun() {
			[[ "$BUILD_ARCH" == arm64 && "$*" == "run build" ]] || exit 2
			mkdir -p dist/public
			echo binary > dist/ceralive
			chmod a-x dist/ceralive
			echo html > dist/index.html
			${indexCommand}
			echo 'Production notification guard: 1 keys, 1 locales, 0 failures'
		}
		source "$1"
	`;
	const script = `${repoRoot}scripts/ci/verify-arm64-package.sh`;
	return spawnSync('bash', ['-c', fixture, 'proof', script], {
		cwd: dir,
		encoding: 'utf8',
	});
}

test('ARM64 package proof rejects a symlink to a nonempty frontend index', () => {
	const run = runPackageProofFixture('ln -s ../index.html dist/public/index.html');
	expect(run.status, run.stderr).toBe(1);
	expect(run.stderr).toContain('Expected regular non-symlink: dist/public/index.html');
});

test('ARM64 package proof rejects a nonexecutable regular binary', () => {
	const run = runPackageProofFixture('cp dist/index.html dist/public/index.html');
	expect(run.status, run.stderr).toBe(1);
	expect(run.stderr).toContain('Expected executable: dist/ceralive');
});

for (const [code, visual, result] of [
	['true', 'true', 'failure'],
	['true', 'true', 'cancelled'],
	['true', 'true', 'skipped'],
	['true', 'false', 'failure'],
	['true', 'false', 'cancelled'],
	['true', 'false', 'skipped'],
	['false', 'false', 'failure'],
	['false', 'false', 'cancelled'],
]) {
	test(`summary rejects shared-tests=${result} code=${code} visual=${visual}`, () => {
		const step = YAML.parse(workflowSource).jobs.test.steps[0];
		const results = replaceExactly(
			step.env.RESULTS,
			sharedResult,
			`shared-tests=${result}`,
		).replaceAll(/([\w-]+)=\$\{\{ needs[^}]+\.result \}\}/gu, (_, id) => {
			const selected = id === 'test-visual' ? visual : code;
			return `${id}=${id === 'changes' || selected === 'true' ? 'success' : 'skipped'}`;
		});
		const run = spawnSync('bash', ['-e', '-c', step.run], {
			env: { CODE_CHANGED: code, VISUAL_CHANGED: visual, RESULTS: results },
			encoding: 'utf8',
			timeout: 5000,
		});
		expect(run.status, run.stdout + run.stderr).toBe(1);
		const reason =
			result === 'skipped'
				? 'code changed but these jobs skipped: shared-tests'
				: `Build Check job(s) did not succeed: shared-tests=${result}`;
		expect(run.stdout.trimEnd().split('\n').at(-1)).toBe(`::error::${reason}`);
	});
}

const mutations = [
	{
		name: 'missing source-component catalog generation',
		expectedError: 'test-e2e must contain exactly one "Generate source component catalogs" step',
		apply: (source) => replaceExactly(source, catalogGenerationStep, ''),
	},
	{
		name: 'conditional source-component catalog generation',
		expectedError: 'test-e2e catalog generation condition must be',
		apply: (source) =>
			replaceExactly(
				source,
				'      - name: Generate source component catalogs',
				`      - name: Generate source component catalogs\n        if: ${expression('false')}`,
			),
	},
	{
		name: 'Paraglide compilation without the custom registry',
		expectedError: 'test-e2e catalog generation command must be',
		apply: (source) =>
			replaceExactly(
				source,
				'bun run --filter @ceraui/i18n generate:i18n',
				'bun run --filter @ceraui/i18n compile-messages',
				2,
			),
	},
	{
		name: 'catalog generation after the E2E servers start',
		expectedError:
			'test-e2e must place "Generate source component catalogs" before "Start E2E servers"',
		apply: (source) =>
			replaceExactly(
				replaceExactly(source, catalogGenerationStep, ''),
				'      - name: Run accessibility then planned functional passes',
				`${catalogGenerationStep}\n      - name: Run accessibility then planned functional passes`,
			),
	},
	{
		name: 'single-project matrix even when the old matrix survives in a comment',
		expectedError: 'test-e2e matrix.include must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'          - project: mobile\n            shard: 1\n            total: 3\n          - project: mobile\n            shard: 2\n            total: 3\n          - project: mobile\n            shard: 3\n            total: 3',
				'          # project: mobile\n          - project: desktop\n            shard: 1\n            total: 5',
			),
	},
	{
		name: 'wrong setup dependency even when the old dependency survives in a comment',
		expectedError: 'test-e2e.needs must equal',
		apply: (source) =>
			replaceExactly(
				source,
				`    name: E2E (${matrixProject} shard ${matrixShard}/${matrixTotal})\n    needs: [changes, setup-e2e]`,
				`    name: E2E (${matrixProject} shard ${matrixShard}/${matrixTotal})\n    # needs: [changes, setup-e2e]\n    needs: [changes, test-fe]`,
			),
	},
	{
		name: 'colliding static blob artifact even when the unique name survives in a comment',
		expectedError: 'functional blob artifact name must be',
		apply: (source) =>
			replaceExactly(
				source,
				`          name: ${uniqueBlobName}`,
				`          # name: ${uniqueBlobName}\n          name: blob-report-e2e`,
			),
	},
	{
		name: 'static browser cache keys even when exact-version keys survive in comments',
		expectedError: 'setup-e2e browser cache key must be',
		apply: (source) =>
			replaceExactly(
				source,
				`          key: ${browserCacheKey}`,
				`          # key: ${browserCacheKey}\n          key: Linux-ms-playwright-static`,
				2,
			),
	},
	{
		name: 're-guarding the browser install on the cache hit',
		expectedError: 'setup-e2e browser install condition must be',
		apply: (source) =>
			replaceExactly(
				source,
				'      - name: Install Playwright browsers\n        working-directory: CeraUI',
				"      - name: Install Playwright browsers\n        if: steps.playwright-cache.outputs.cache-hit != 'true'\n        working-directory: CeraUI",
				2,
			),
	},
	{
		name: 'stale download-artifact major',
		expectedError: 'test-e2e frontend download action must be',
		apply: (source) =>
			replaceExactly(
				source,
				'      - name: Download frontend dist\n        uses: actions/download-artifact@v8',
				'      - name: Download frontend dist\n        uses: actions/download-artifact@v7',
			),
	},
	{
		name: 'E2E startup without the pinned srtla runtime',
		expectedError: 'setup-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(source, srtlaRuntimeUrl, srtlaDriftedUrl, SRTLA_PREPARE_LANES),
	},
	{
		name: 'functional E2E startup using the Vite dev server',
		expectedError: 'test-e2e frontend production preview command must include',
		apply: (source) =>
			replaceExactly(
				source,
				'bun run --filter frontend preview -- --host 127.0.0.1 --port 6173',
				'bun run --filter frontend dev -- --host 127.0.0.1 --port 6173',
			),
	},
	{
		name: 'FE shard fan-out silently narrowed even when the old matrix survives in a comment',
		expectedError: 'test-fe matrix.shard must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'        shard: [1, 2, 3, 4]',
				'        # shard: [1, 2, 3, 4]\n        shard: [1, 2]',
			),
	},
	{
		name: 'FE blob upload losing the hidden-files opt-in a dot-directory needs',
		expectedError: 'test-fe blob hidden files',
		apply: (source) => replaceExactly(source, '          include-hidden-files: true\n', ''),
	},
	{
		name: 'FE shards uploading one colliding artifact name',
		expectedError: 'test-fe blob artifact name',
		apply: (source) =>
			replaceExactly(
				source,
				`          name: vitest-blob-${matrixShard}`,
				'          name: vitest-blob',
			),
	},
	{
		name: 'shard env drifting away from the declared matrix width',
		expectedError: 'test-fe VITEST_SHARD',
		apply: (source) =>
			replaceExactly(
				source,
				`      VITEST_SHARD: ${matrixShard}/4`,
				`      VITEST_SHARD: ${matrixShard}/3`,
			),
	},
	{
		name: 'summary job no longer gated on the merged FE report',
		expectedError: 'verify.needs must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'    needs: [test-fe, merge-fe-reports, guardrails,',
				'    needs: [test-fe, guardrails,',
			),
	},
	{
		// The defect this whole needs list exists for: setup-e2e's failure skips the
		// E2E lanes downstream instead of failing them, so a summary that omits it
		// reports green for a run that never executed a single E2E test.
		name: 'summary job that cannot see a failing E2E setup',
		expectedError: 'test.needs must equal',
		apply: (source) =>
			replaceExactly(source, '      - setup-e2e\n      - test-e2e\n', '      - test-e2e\n'),
	},
	{
		name: 'docs-only gate that can never yield code=false',
		expectedError: 'changes predicate quantifier must be',
		apply: (source) =>
			replaceExactly(
				source,
				"          predicate-quantifier: 'every'\n",
				"          # predicate-quantifier: 'every'\n",
			),
	},
	{
		name: 'changes job whose code output is never mapped to the filter step',
		expectedError: 'changes code output must be',
		apply: (source) =>
			replaceExactly(
				source,
				`      code: ${expression('steps.filter.outputs.code')}`,
				`      code: ${expression('steps.filter.outputs.changed')}`,
			),
	},
	{
		name: 'code job gated on an output whose changes dependency was dropped',
		expectedError: 'shared-tests.needs must include "changes"',
		apply: (source) =>
			replaceExactly(source, '  shared-tests:\n    needs: changes\n', '  shared-tests:\n'),
	},
	{
		name: 'summary job that stops running when its needs skip',
		expectedError: 'test summary condition must be',
		apply: (source) =>
			replaceExactly(
				source,
				`    name: Test (unit + E2E guardrails)\n    if: ${expression('always()')}\n`,
				'    name: Test (unit + E2E guardrails)\n',
			),
	},
	{
		name: 'summary job that treats an unexplained skip on a code PR as a pass',
		expectedError: 'test summary unexplained-skip branch must include',
		apply: (source) =>
			replaceExactly(
				source,
				`              echo "::error::code changed but these jobs skipped:${shellVar('skipped')}"\n              exit 1\n`,
				`              echo "note: skipped:${shellVar('skipped')}"\n`,
			),
	},
	{
		name: 'hardware preflight dropped along with the frontend test script that chained it',
		expectedError: 'guardrails must contain exactly one "Input-picker hardware preflight" step',
		apply: (source) =>
			replaceExactly(
				source,
				'      - name: Input-picker hardware preflight\n        working-directory: CeraUI\n        run: bun run --filter frontend test:hardware-preflight\n',
				'',
			),
	},
	{
		name: 'reference backend auth seeding removed',
		expectedError: 'test-e2e must contain exactly one "Seed E2E auth state" step',
		apply: (source) =>
			replaceExactly(
				source,
				'      - name: Seed E2E auth state\n        working-directory: CeraUI\n        run: E2E_PASSWORD=12345678 bun run scripts/ci/seed-e2e-auth.ts\n\n',
				'',
			),
	},
];

const staticOnlyFalseGreenMutations = [
	{
		name: 'drifted runtime URL retained only in a comment',
		expectedError: 'setup-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				`            ${srtlaRuntimeUrl}`,
				`            ${srtlaDriftedUrl} # ${srtlaRuntimeUrl}`,
				SRTLA_PREPARE_LANES,
			),
	},
	{
		name: 'drifted runtime digest retained only in a comment',
		expectedError: 'setup-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				`            ${srtlaRuntimeSha256} \\`,
				`            ${'0'.repeat(64)} \\ # ${srtlaRuntimeSha256}`,
				SRTLA_PREPARE_LANES,
			),
	},
	{
		name: 'Package metadata check hidden in a false branch',
		expectedError: 'setup-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'          test "$(dpkg-deb --field "$package_path" Package)" = srtla',
				'          if false; then\n            test "$(dpkg-deb --field "$package_path" Package)" = srtla\n          fi',
				SRTLA_PREPARE_LANES,
			),
	},
	{
		name: 'chmod hidden in a false branch',
		expectedError: 'test-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				`          chmod +x "$runtime_bin"\n${activateChmodSuccessor}`,
				`          if false; then\n            chmod +x "$runtime_bin"\n          fi\n${activateChmodSuccessor}`,
			),
	},
	{
		name: 'live-producer binary export retained only in a comment',
		expectedError: 'test-be srtla export command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'          echo "SRTLA_SEND_BIN=$runtime_bin" >> "$GITHUB_ENV"',
				'          # echo "SRTLA_SEND_BIN=$runtime_bin" >> "$GITHUB_ENV"',
			),
	},
	{
		name: 'live-producer binary export hidden in a false branch',
		expectedError: 'test-be srtla export command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'          echo "SRTLA_SEND_BIN=$runtime_bin" >> "$GITHUB_ENV"',
				'          if false; then\n            echo "SRTLA_SEND_BIN=$runtime_bin" >> "$GITHUB_ENV"\n          fi',
			),
	},
	{
		name: 'GITHUB_PATH update hidden in a false branch',
		expectedError: 'test-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'          echo "$runtime_dir" >> "$GITHUB_PATH"',
				'          if false; then\n            echo "$runtime_dir" >> "$GITHUB_PATH"\n          fi',
			),
	},
	{
		name: 'setup path assignment hidden in dead JavaScript',
		expectedError: 'test-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'            setup.srtla_path = runtime_dir;',
				'            if (false) {\n              setup.srtla_path = runtime_dir;\n            }',
			),
	},
	{
		name: 'runtime assertions hidden in a false branch',
		expectedError: 'test-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'          test -x "$runtime_bin"\n          test "$(command -v srtla_send)" = "$runtime_bin"',
				'          if false; then\n            test -x "$runtime_bin"\n            test "$(command -v srtla_send)" = "$runtime_bin"\n          fi',
			),
	},
	{
		name: 'chmod retained only as quoted output',
		expectedError: 'test-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				`          chmod +x "$runtime_bin"\n${activateChmodSuccessor}`,
				`          printf '%s\\n' 'chmod +x "$runtime_bin"'\n${activateChmodSuccessor}`,
			),
	},
	{
		name: 'runtime URL retained only in a here-document',
		expectedError: 'setup-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				`            ${srtlaRuntimeUrl}`,
				`            ${srtlaDriftedUrl}\n          cat <<'PINNED_URL'\n          ${srtlaRuntimeUrl}\n          PINNED_URL`,
				SRTLA_PREPARE_LANES,
			),
	},
	{
		name: 'Package metadata check retained only in an uncalled function',
		expectedError: 'setup-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'          test "$(dpkg-deb --field "$package_path" Package)" = srtla',
				'          verify_package() {\n            test "$(dpkg-deb --field "$package_path" Package)" = srtla\n          }',
				SRTLA_PREPARE_LANES,
			),
	},
	{
		name: 'same-shell PATH export removed',
		expectedError: 'test-e2e srtla command plan must equal',
		apply: (source) => replaceExactly(source, '          export PATH="$runtime_dir:$PATH"', ''),
	},
	{
		name: 'same-shell PATH export retained only in a comment',
		expectedError: 'test-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'          export PATH="$runtime_dir:$PATH"',
				'          # export PATH="$runtime_dir:$PATH"',
			),
	},
	{
		name: 'same-shell PATH export hidden in a false branch',
		expectedError: 'test-e2e srtla command plan must equal',
		apply: (source) =>
			replaceExactly(
				source,
				'          export PATH="$runtime_dir:$PATH"',
				'          if false; then\n            export PATH="$runtime_dir:$PATH"\n          fi',
			),
	},
	{
		name: 'same-shell PATH export ordered after command lookup',
		expectedError: 'test-e2e srtla command plan must equal',
		apply: (source) => {
			const withoutExport = replaceExactly(
				source,
				'          export PATH="$runtime_dir:$PATH"',
				'',
			);
			return replaceExactly(
				withoutExport,
				'          test "$(command -v srtla_send)" = "$runtime_bin"',
				'          test "$(command -v srtla_send)" = "$runtime_bin"\n          export PATH="$runtime_dir:$PATH"',
			);
		},
	},
];

describe('Build Check semantic workflow contract', () => {
	test('the /src guard detects import, request, template, and concatenated forms', () => {
		const probe = [
			'import value from "/src/direct.ts";',
			`fetch(\`/src/${String.fromCharCode(36)}{name}.ts\`);`,
			'new Request("/src/request.ts");',
			'const route = "/src" + "/concatenated.ts";',
			'const raw = String.raw`/src/\\u$' + '{name}`;',
		].join('\n');
		expect(runtimeSourceReferenceLines('probe.ts', probe)).toEqual([1, 2, 3, 4, 5]);
	});

	test('production-preview E2E sources do not import Vite-served /src modules', () => {
		expect(e2eSourceDependencies).toEqual([]);
	});

	test('accepts the committed workflow', () => {
		expect(() => assertBuildCheckContract(caller)).not.toThrow();
	});

	for (const mutation of mutations) {
		test(`rejects an actionlint-valid ${mutation.name}`, () => {
			const mutated = mutation.apply(workflowSource);
			expect(() => YAML.parse(mutated)).not.toThrow();
			expect(() => assertBuildCheckGraph(YAML.parse(mutated))).toThrow(mutation.expectedError);
		});
	}

	for (const mutation of staticOnlyFalseGreenMutations) {
		test(`rejects static-only false-green: ${mutation.name}`, () => {
			const mutated = mutation.apply(workflowSource);
			expect(() => YAML.parse(mutated)).not.toThrow();
			expect(() => assertBuildCheckGraph(YAML.parse(mutated))).toThrow(mutation.expectedError);
		});
	}
});
