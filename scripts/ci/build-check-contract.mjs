import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { file, YAML } from 'bun';

const expression = (body) => `${'$' + '{{'} ${body} }}`;
const shellVar = (name) => `${'$' + '{'}${name}}`;
const matrixProject = expression('matrix.project');
const matrixShard = expression('matrix.shard');
const matrixTotal = expression('matrix.total');
// The FE unit lane is sharded STATICALLY. The workspace CI manifest models each
// leg by literal id, so the shard list is a contract, not a tuning knob.
const sharedBun = 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6';
const FE_SHARDS = [1, 2, 3, 4];
const FE_SHARD_SPEC = `${matrixShard}/${FE_SHARDS.length}`;
const FE_BLOB_ARTIFACT = `vitest-blob-${matrixShard}`;
const FE_BLOB_DIR = 'apps/frontend/.vitest/blob';
const E2E_MATRIX = [
	{ project: 'desktop', shard: 1, total: 5 },
	{ project: 'desktop', shard: 2, total: 5 },
	{ project: 'desktop', shard: 3, total: 5 },
	{ project: 'desktop', shard: 4, total: 5 },
	{ project: 'desktop', shard: 5, total: 5 },
	{ project: 'mobile', shard: 1, total: 3 },
	{ project: 'mobile', shard: 2, total: 3 },
	{ project: 'mobile', shard: 3, total: 3 },
];
const E2E_REPORT_SUFFIX = `${matrixProject}-${matrixShard}-of-${matrixTotal}`;
// `-v2-` retires a cache entry that was missing chromium_headless_shell. Bumping
// the namespace is what abandons a poisoned entry — actions/cache cannot
// overwrite one, because it never re-saves on an exact-key hit.
const PLAYWRIGHT_CACHE_KEY = `${expression('runner.os')}-ms-playwright-v2-${expression(
	'steps.playwright-version.outputs.version',
)}`;
const PLAYWRIGHT_RESTORE_KEY = `${expression('runner.os')}-ms-playwright-v2-`;
// Docs-only gating. `predicate-quantifier: 'every'` is what makes the exclusion
// list able to yield `code=false` at all; under the action's default `some` the
// leading `**` matches on its own and a README-only PR still reports `true`.
const CODE_FILTER_PATTERNS = [
	'**',
	'!**/*.md',
	'!docs/**',
	'!LICENSE*',
	'!.github/PULL_REQUEST_TEMPLATE.md',
	'!.github/ISSUE_TEMPLATE/**',
	'!inspiration/**',
];
const CODE_GATE = expression("needs.changes.outputs.code == 'true'");
const MERGE_GATE = expression("!cancelled() && needs.changes.outputs.code == 'true'");
const SHARED_JOBS = [
	'test-fe',
	'merge-fe-reports',
	'guardrails',
	'test-be',
	'package-contracts',
	'quality',
];
const GATED_JOBS = [
	'shared-tests',
	'cerastream-client-live',
	'journal-conformance',
	'setup-e2e',
	'test-e2e',
	'merge-e2e-reports',
	'build',
];
const SUMMARY_NEEDS = ['changes', ...GATED_JOBS.slice(0, -1), 'test-visual', 'build'];
const SRTLA_RUNTIME_ARTIFACT = 'srtla-send-runtime-amd64-v4.2.0';
const SRTLA_RUNTIME_URL =
	'https://github.com/CERALIVE/srtla-send-rs/releases/download/v4.2.0/srtla_4.2.0_amd64.deb';
const SRTLA_RUNTIME_SHA256 = 'ec6ed389cf80c472dd1ebf3d8fd820c3bd1517517d54fbf24420322a7affd14f';
const SRTLA_PREPARE_COMMANDS = [
	'set -euo pipefail',
	'package_dir="dist/ci-packages"',
	'package_path="$package_dir/srtla_4.2.0_amd64.deb"',
	'runtime_root="dist/ci-runtime"',
	'mkdir -p "$package_dir" "$runtime_root"',
	`curl --fail --location --silent --show-error --output "$package_path" ${SRTLA_RUNTIME_URL}`,
	`printf '%s  %s\\n' ${SRTLA_RUNTIME_SHA256} "$package_path" | sha256sum --check`,
	'test "$(dpkg-deb --field "$package_path" Package)" = srtla',
	'test "$(dpkg-deb --field "$package_path" Version)" = 4.2.0',
	'test "$(dpkg-deb --field "$package_path" Architecture)" = amd64',
	'dpkg-deb --extract "$package_path" "$runtime_root"',
	'test -f "$runtime_root/usr/bin/srtla_send"',
];
// The backend lane fetches its own copy instead of consuming `setup-e2e`'s
// artifact, so the live-producer test can run without `test-be` depending on the
// frontend build. Asserting the SAME command plan in both jobs is what stops the
// two copies pinning different releases.
const SRTLA_EXPORT_COMMANDS = [
	'set -euo pipefail',
	'runtime_bin="$GITHUB_WORKSPACE/CeraUI/dist/ci-runtime/usr/bin/srtla_send"',
	'chmod +x "$runtime_bin"',
	'test -x "$runtime_bin"',
	'echo "SRTLA_SEND_BIN=$runtime_bin" >> "$GITHUB_ENV"',
];
const SRTLA_ACTIVATE_COMMANDS = [
	'set -euo pipefail',
	'runtime_dir="$GITHUB_WORKSPACE/CeraUI/dist/ci-runtime/usr/bin"',
	'runtime_bin="$runtime_dir/srtla_send"',
	'chmod +x "$runtime_bin"',
	'echo "$runtime_dir" >> "$GITHUB_PATH"',
	'export PATH="$runtime_dir:$PATH"',
	`RUNTIME_DIR="$runtime_dir" bun -e '
const path = "apps/backend/setup.json";
const setup = await Bun.file(path).json();
const runtime_dir = process.env.RUNTIME_DIR;
if (!runtime_dir) throw new Error("RUNTIME_DIR is required");
setup.srtla_path = runtime_dir;
await Bun.write(path, JSON.stringify(setup, null, 2) + "\\n");
'`,
	'test -x "$runtime_bin"',
	'test "$(command -v srtla_send)" = "$runtime_bin"',
];

function fail(message) {
	throw new Error(message);
}

function asRecord(value, label) {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		fail(`${label} must be an object`);
	}
	return value;
}

function asList(value, label) {
	if (!Array.isArray(value)) fail(`${label} must be a list`);
	return value;
}

function assertExact(actual, expected, label) {
	if (!Object.is(actual, expected)) {
		fail(`${label} must be ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}
}

function assertList(actual, expected, label) {
	const list = asList(actual, label);
	if (JSON.stringify(list) !== JSON.stringify(expected)) {
		fail(`${label} must equal ${JSON.stringify(expected)}, got ${JSON.stringify(list)}`);
	}
}

function assertIncludes(actual, expected, label) {
	if (typeof actual !== 'string' || !actual.includes(expected)) {
		fail(`${label} must include ${JSON.stringify(expected)}`);
	}
}

function stepsOf(job, label) {
	return asList(job.steps, `${label}.steps`).map((step, index) =>
		asRecord(step, `${label}.steps[${index}]`),
	);
}

function findStep(steps, name, label) {
	const matches = steps.filter((step) => step.name === name);
	if (matches.length !== 1) {
		fail(`${label} must contain exactly one ${JSON.stringify(name)} step`);
	}
	return matches[0];
}

function withValues(step, label) {
	return asRecord(step.with, `${label}.with`);
}

function assertBrowserCache(steps, label) {
	const version = findStep(steps, 'Resolve Playwright browser version', label);
	assertExact(version.id, 'playwright-version', `${label} version step id`);
	assertIncludes(version.run, 'bunx --bun playwright --version', `${label} version command`);

	const cache = findStep(steps, 'Cache Playwright browsers', label);
	assertExact(cache.id, 'playwright-cache', `${label} browser cache id`);
	assertExact(cache.uses, 'actions/cache@v6', `${label} browser cache action`);
	const cacheWith = withValues(cache, `${label} browser cache`);
	assertExact(cacheWith.path, '~/.cache/ms-playwright', `${label} browser cache path`);
	assertExact(cacheWith.key, PLAYWRIGHT_CACHE_KEY, `${label} browser cache key`);
	assertExact(
		String(cacheWith['restore-keys']).trim(),
		PLAYWRIGHT_RESTORE_KEY,
		`${label} browser restore key`,
	);

	// The install MUST stay unconditional. Guarding it on the cache hit is what
	// made a cache missing a browser permanently unrepairable: the guard skipped
	// the only step that could restore it, and the exact-key hit stopped the cache
	// being re-saved, so all four E2E shards failed at `browserType.launch`.
	const install = findStep(steps, 'Install Playwright browsers', label);
	assertExact(install.if, undefined, `${label} browser install condition`);
	assertExact(
		install.run,
		'bun run --filter frontend test:e2e:install-browser',
		`${label} browser install command`,
	);
}

// Discovery is independent in each job. Compare before spending time on servers;
// merge still verifies actual outcomes and reconstructs the authoritative plans.
async function checkLane() {
	const { PROJECT: project, SHARD: shard } = process.env;
	const id = `${project}-${shard}`;
	const root = 'apps/frontend/test-results';
	const reference = await file(`${root}/reference/EXPECTED.json`).json();
	const input = await file(`${root}/list-${id}/input.json`).json();
	const plan = input.plans[id];
	const access = id === 'desktop-1';
	const positions = plan.passes.flatMap((pass, i) => (pass.name === 'a11y' ? [i] : []));
	if (
		!plan.planDigest ||
		!isDeepStrictEqual(plan, reference.plans[id]) ||
		!isDeepStrictEqual(input[project], reference[project]) ||
		!isDeepStrictEqual(input.a11y, access ? reference.a11y : undefined) ||
		!isDeepStrictEqual(positions, access ? [0] : [])
	) {
		fail(`Census or plan mismatch: ${id}. Re-run all jobs in one attempt.`);
	}
}

const runStep = (name, run, env) => ({
	name,
	'working-directory': 'CeraUI',
	...(env && { env }),
	run,
});
const script = (...lines) => `${lines.join('\n')}\n`;
const nodeStep = {
	name: 'Setup Node.js',
	uses: 'actions/setup-node@v7',
	with: { 'node-version': expression('env.NODE_VERSION') },
};

function assertBrowserGraph(root) {
	const { jobs } = root;
	assertList(
		[root.on],
		[{ push: { branches: ['main'] }, pull_request: { branches: ['main'] } }],
		'triggers',
	);
	assertList([root.permissions], [{ contents: 'read' }], 'permissions');
	assertList([root.env], [{ NODE_VERSION: '26' }], 'workflow env');
	const common = {
		CI: 'true',
		CERAUI_E2E_ISOLATED: '1',
		E2E_IMPACT: expression('needs.changes.outputs.impact'),
	};
	for (const id of ['changes', 'guardrails', 'setup-e2e', 'test-e2e', 'merge-e2e-reports']) {
		const job = jobs[id];
		assertExact(job['runs-on'], 'ubuntu-latest', `${id} runner`);
		for (const key of ['defaults', 'continue-on-error', 'container']) {
			assertExact(job[key], undefined, `${id} ${key}`);
		}
		if (id !== 'changes') assertExact(job.permissions, undefined, `${id} permissions`);
		if (id !== 'test-e2e') assertExact(job.strategy, undefined, `${id} strategy`);
		if (id === 'changes' || id === 'guardrails') {
			assertExact(job.env, undefined, `${id} env`);
			continue;
		}
		const env =
			id === 'test-e2e'
				? {
						...common,
						PROJECT: matrixProject,
						SHARD: matrixShard,
						TOTAL_SHARDS: matrixTotal,
						CERAUI_BUILD_ID: 'ci-e2e',
					}
				: common;
		assertList([job.env], [env], `${id} env`);
		assertList(
			job.steps.slice(0, 5),
			[
				{ name: 'Checkout CeraUI', uses: 'actions/checkout@v7', with: { path: 'CeraUI' } },
				nodeStep,
				{ name: 'Setup Bun', uses: 'oven-sh/setup-bun@v2', with: { 'bun-version': '1.5.0' } },
				{ ...jobs['package-contracts'].steps[3], uses: 'actions/cache@v6' },
				runStep('Install dependencies', 'bun install --frozen-lockfile'),
			],
			`${id} setup`,
		);
		for (const step of job.steps) {
			assertExact(step['continue-on-error'], undefined, `${id} failure policy`);
			assertExact(step.shell, undefined, `${id} shell`);
		}
	}
	assertExact(jobs['setup-e2e'].needs, 'changes', 'setup-e2e.needs');
	assertExact(jobs['test-e2e'].strategy['fail-fast'], false, 'test-e2e fail-fast');
	assertList(jobs['merge-e2e-reports'].needs, ['changes', 'test-e2e'], 'merge-e2e-reports.needs');
	const guards = jobs.guardrails.steps;
	assertExact(guards.length, 12, 'guardrails step count');
	assertList(
		guards.slice(-4, -1),
		[
			nodeStep,
			runStep(
				'Prepare headless Chromium for lane cleanup tests',
				script(
					'set -euo pipefail',
					'command -v zip',
					'command -v unzip',
					'bun run --filter frontend test:e2e:install-deps',
					'bun run --filter frontend test:e2e:install-browser',
				),
			),
			runStep('Build Check workflow shape gate', 'bun run test:build-check-shape'),
		],
		'guardrails browser prerequisites',
	);

	const setup = jobs['setup-e2e'].steps;
	const lane = jobs['test-e2e'].steps;
	const results = 'CeraUI/apps/frontend/test-results';
	const expected = `e2e-expected-${expression('github.run_attempt')}`;
	const artifact = `e2e-lane-${E2E_REPORT_SUFFIX}`;
	const diagnostic = expression('!cancelled()');
	const upload = 'actions/upload-artifact@v7';
	const download = 'actions/download-artifact@v8';
	const required = { 'if-no-files-found': 'error', 'retention-days': 1 };
	const scenario = { MOCK_SCENARIO: 'multi-modem-wifi' };
	const auth = { ...scenario, E2E_PASSWORD: '12345678' };
	const catalogs = 'bun run --filter @ceraui/i18n generate:i18n';
	const seed = 'bun run scripts/ci/seed-e2e-auth.ts';
	const cli = 'bun scripts/ci/run-e2e-lane.mjs';
	const browser = [
		'Resolve Playwright browser version',
		'Cache Playwright browsers',
		'Install Playwright browsers',
	];
	for (const [id, steps, names] of [
		['setup-e2e', setup, [...browser, 'Prepare pinned srtla-send runtime']],
		['test-e2e', lane, ['Install Playwright system dependencies', ...browser]],
	]) {
		assertList(
			steps.slice(5, 9).map((step) => step.name),
			names,
			`${id} browser order`,
		);
		for (const step of steps.slice(5, 9)) {
			assertExact(step.if, undefined, `${id} browser condition`);
			assertExact(step.env, undefined, `${id} browser env`);
		}
	}
	assertList(
		setup.slice(9),
		[
			runStep('Frontend typecheck (svelte-check)', 'bun run --filter frontend check'),
			runStep('Build frontend once', 'bun run build:frontend', { CERAUI_BUILD_ID: 'ci-e2e' }),
			runStep(
				'Bundle size report (initial-route JS gzip budget)',
				'bun scripts/ci/bundle-report.mjs',
			),
			{
				name: 'Upload frontend dist',
				uses: upload,
				with: { name: 'frontend-dist', path: 'CeraUI/dist/public/', ...required },
			},
			{
				name: 'Upload srtla-send runtime',
				uses: upload,
				with: { name: SRTLA_RUNTIME_ARTIFACT, path: 'CeraUI/dist/ci-runtime/', ...required },
			},
			runStep(
				'List independent E2E census and planned partitions',
				script(
					'set -euo pipefail',
					catalogs,
					`E2E_PASSWORD=12345678 ${seed}`,
					`E2E_PASSWORD=12345678 ${cli} list`,
				),
				{ ...scenario, CERAUI_BUILD_ID: 'ci-e2e' },
			),
			{
				name: 'Upload independent E2E census',
				uses: upload,
				with: { name: expected, path: `${results}/EXPECTED.json`, ...required },
			},
		],
		'setup-e2e build and census',
	);
	const start = findStep(lane, 'Start E2E servers', 'test-e2e');
	const stop = findStep(lane, 'Stop E2E servers', 'test-e2e');
	assertIncludes(stop.run, 'kill "$(cat "$pidfile")"', 'test-e2e cleanup');
	assertExact(
		findStep(lane, 'Upload lane receipt and blobs', 'test-e2e').with.name,
		artifact,
		'functional blob artifact name',
	);
	assertList(
		lane.slice(9),
		[
			{
				name: 'Download frontend dist',
				uses: download,
				with: { name: 'frontend-dist', path: 'CeraUI/dist/public' },
			},
			{
				name: 'Download srtla-send runtime',
				uses: download,
				with: { name: SRTLA_RUNTIME_ARTIFACT, path: 'CeraUI/dist/ci-runtime' },
			},
			runStep(
				'Activate srtla-send runtime',
				findStep(lane, 'Activate srtla-send runtime', 'test-e2e').run,
			),
			{
				name: 'Download independent E2E census',
				uses: download,
				with: { name: expected, path: `${results}/reference` },
			},
			runStep('Generate source component catalogs', catalogs),
			runStep('Seed E2E auth state', `E2E_PASSWORD=12345678 ${seed}`),
			runStep(
				'List unsharded project and restore seeded backend config',
				script('set -euo pipefail', `${cli} list`, seed),
				auth,
			),
			runStep(
				'Check lane against independent E2E census',
				'bun scripts/ci/build-check-contract.mjs --lane',
			),
			runStep(start.name, start.run),
			runStep('Run accessibility then planned functional passes', `${cli} run`, auth),
			{ name: stop.name, if: 'always()', 'working-directory': 'CeraUI', run: stop.run },
			{
				name: 'Upload E2E timing artifacts',
				if: 'always()',
				uses: upload,
				with: {
					name: `e2e-timing-${matrixProject}-${matrixShard}`,
					path: script(`${results}/*.json`, `${results}/*.log`, `${results}/*-blob/`),
					'if-no-files-found': 'ignore',
				},
			},
			{
				name: 'Upload lane receipt and blobs',
				if: diagnostic,
				uses: upload,
				with: {
					name: artifact,
					path: `${results}/artifacts/${artifact}/`,
					...required,
				},
			},
		],
		'test-e2e execution',
	);
	assertList(
		jobs['merge-e2e-reports'].steps.slice(5),
		[
			{
				name: 'Download lane receipts and blobs',
				uses: download,
				with: {
					pattern: 'e2e-lane-*-of-*',
					path: `${results}/artifacts`,
					'merge-multiple': false,
				},
			},
			{
				name: 'Download independent E2E census',
				if: diagnostic,
				uses: download,
				with: { name: expected, path: results },
			},
			{
				name: 'Replay available reports and verify complete membership',
				if: diagnostic,
				'working-directory': 'CeraUI',
				run: `${cli} merge`,
			},
			{
				name: 'Upload rejected E2E archive diagnostics',
				if: expression('failure() && !cancelled()'),
				uses: upload,
				with: {
					name: `e2e-merge-diagnostic-${expression('github.run_attempt')}`,
					path: `${results}/verified/diagnostic.json`,
					'if-no-files-found': 'ignore',
					'retention-days': 1,
				},
			},
			{
				name: 'Upload merged E2E report',
				if: 'always()',
				uses: upload,
				with: {
					name: 'e2e-html-report',
					path: 'CeraUI/apps/frontend/playwright-report/',
					'if-no-files-found': 'ignore',
				},
			},
		],
		'merge-e2e-reports verification',
	);
}

function assertStepOrder(steps, beforeName, afterName, label) {
	const beforeIndex = steps.findIndex((step) => step.name === beforeName);
	const afterIndex = steps.findIndex((step) => step.name === afterName);
	if (beforeIndex === -1 || afterIndex === -1 || beforeIndex >= afterIndex) {
		fail(`${label} must place ${JSON.stringify(beforeName)} before ${JSON.stringify(afterName)}`);
	}
}

// These two workflow steps deliberately use straight-line shell. Parse only
// continuations and the existing multiline single-quoted `bun -e` payload;
// anything more expressive must fail the exact command plan below.
function straightLineShellCommands(run, label) {
	if (typeof run !== 'string') fail(`${label} must be a shell script`);
	const commands = [];
	let fragments = [];
	let inSingleQuote = false;

	for (const rawLine of run.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (line.length === 0) continue;

		fragments.push(line.endsWith('\\') && !inSingleQuote ? line.slice(0, -1).trimEnd() : line);
		const quoteCount = [...line].filter((character) => character === "'").length;
		if (quoteCount % 2 === 1) inSingleQuote = !inSingleQuote;
		if (inSingleQuote || line.endsWith('\\')) continue;

		commands.push(fragments.join(fragments[0]?.includes("bun -e '") ? '\n' : ' '));
		fragments = [];
	}

	if (inSingleQuote || fragments.length > 0) fail(`${label} must have balanced commands`);
	return commands;
}

function assertSrtlaRuntime(setupSteps, e2eSteps, backendSteps) {
	const prepare = findStep(setupSteps, 'Prepare pinned srtla-send runtime', 'setup-e2e');
	assertExact(prepare['working-directory'], 'CeraUI', 'setup-e2e srtla working directory');
	assertList(
		straightLineShellCommands(prepare.run, 'setup-e2e srtla commands'),
		SRTLA_PREPARE_COMMANDS,
		'setup-e2e srtla command plan',
	);

	const backendPrepare = findStep(backendSteps, 'Prepare pinned srtla-send runtime', 'test-be');
	assertExact(backendPrepare['working-directory'], 'CeraUI', 'test-be srtla working directory');
	assertList(
		straightLineShellCommands(backendPrepare.run, 'test-be srtla commands'),
		SRTLA_PREPARE_COMMANDS,
		'test-be srtla command plan',
	);

	const backendExport = findStep(backendSteps, 'Export the live sender binary', 'test-be');
	assertExact(
		backendExport['working-directory'],
		'CeraUI',
		'test-be srtla export working directory',
	);
	assertList(
		straightLineShellCommands(backendExport.run, 'test-be srtla export commands'),
		SRTLA_EXPORT_COMMANDS,
		'test-be srtla export command plan',
	);
	// An export that lands AFTER the suite leaves the live-producer test skipping
	// while every job stays green — the exact false green this gate exists for.
	assertStepOrder(
		backendSteps,
		'Prepare pinned srtla-send runtime',
		'Export the live sender binary',
		'test-be',
	);
	assertStepOrder(backendSteps, 'Export the live sender binary', 'Unit tests (bun)', 'test-be');

	const upload = findStep(setupSteps, 'Upload srtla-send runtime', 'setup-e2e');
	assertExact(upload.uses, 'actions/upload-artifact@v7', 'setup-e2e srtla upload action');
	const uploadWith = withValues(upload, 'setup-e2e srtla upload');
	assertExact(uploadWith.name, SRTLA_RUNTIME_ARTIFACT, 'setup-e2e srtla artifact name');
	assertExact(uploadWith.path, 'CeraUI/dist/ci-runtime/', 'setup-e2e srtla artifact path');
	assertExact(uploadWith['if-no-files-found'], 'error', 'setup-e2e srtla missing-file policy');
	assertExact(uploadWith['retention-days'], 1, 'setup-e2e srtla artifact retention');

	const download = findStep(e2eSteps, 'Download srtla-send runtime', 'test-e2e');
	assertExact(download.uses, 'actions/download-artifact@v8', 'test-e2e srtla download action');
	const downloadWith = withValues(download, 'test-e2e srtla download');
	assertExact(downloadWith.name, SRTLA_RUNTIME_ARTIFACT, 'test-e2e srtla artifact name');
	assertExact(downloadWith.path, 'CeraUI/dist/ci-runtime', 'test-e2e srtla artifact path');

	const activate = findStep(e2eSteps, 'Activate srtla-send runtime', 'test-e2e');
	assertExact(activate['working-directory'], 'CeraUI', 'test-e2e srtla working directory');
	assertList(
		straightLineShellCommands(activate.run, 'test-e2e srtla commands'),
		SRTLA_ACTIVATE_COMMANDS,
		'test-e2e srtla command plan',
	);
	assertStepOrder(
		e2eSteps,
		'Download srtla-send runtime',
		'Activate srtla-send runtime',
		'test-e2e',
	);
	assertStepOrder(e2eSteps, 'Activate srtla-send runtime', 'Start E2E servers', 'test-e2e');
}

function assertChangesGate(jobs) {
	const changes = asRecord(jobs.changes, 'changes');
	const permissions = asRecord(changes.permissions, 'changes.permissions');
	assertExact(permissions.contents, 'read', 'changes contents permission');
	assertExact(permissions['pull-requests'], 'read', 'changes pull-requests permission');
	// Without the explicit job-level mapping every `needs.changes.outputs.code`
	// below resolves to the empty string and the whole gate skips silently.
	assertExact(
		asRecord(changes.outputs, 'changes.outputs').code,
		expression('steps.filter.outputs.code'),
		'changes code output',
	);

	const steps = stepsOf(changes, 'changes');
	const checkout = findStep(steps, 'Checkout', 'changes');
	assertExact(checkout.uses, 'actions/checkout@v7', 'changes checkout action');
	assertExact(withValues(checkout, 'changes checkout')['fetch-depth'], 0, 'changes fetch depth');

	const filter = findStep(steps, 'Detect code changes', 'changes');
	assertExact(filter.uses, 'dorny/paths-filter@v4', 'changes filter action');
	assertExact(filter.id, 'filter', 'changes filter step id');
	const filterWith = withValues(filter, 'changes filter');
	assertExact(filterWith['predicate-quantifier'], 'every', 'changes predicate quantifier');
	const filters = asRecord(YAML.parse(String(filterWith.filters)), 'changes filters');
	assertList(filters.code, CODE_FILTER_PATTERNS, 'changes code filter');
	// A second positive filter sharing this step would be ANDed by `every` and
	// could never match a file; the `code` exclusion list must stand alone.
	assertList(Object.keys(filters), ['code'], 'changes filter names');
	assertList([permissions], [{ contents: 'read', 'pull-requests': 'read' }], 'changes permissions');
	assertExact(
		changes.outputs.impact,
		expression("steps.impact.outputs.paths || 'null'"),
		'changes impact',
	);
	const condition = expression(
		"github.event_name == 'pull_request' && steps.filter.outputs.code == 'true'",
	);
	const visual = findStep(steps, 'Detect visual inputs', 'changes');
	assertList(
		steps,
		[
			{ name: 'Checkout', uses: 'actions/checkout@v7', with: { 'fetch-depth': 0 } },
			{ name: filter.name, uses: filter.uses, id: filter.id, with: filterWith },
			{ name: visual.name, uses: visual.uses, id: visual.id, with: visual.with },
			{
				name: 'Setup Bun for impact data',
				if: condition,
				uses: 'oven-sh/setup-bun@v2',
				with: { 'bun-version': '1.5.0' },
			},
			{
				name: 'Bound changed paths for E2E ordering',
				id: 'impact',
				if: condition,
				'continue-on-error': true,
				env: {
					E2E_PATHS: expression('steps.visual.outputs.all_files'),
					E2E_CHANGED_COUNT: expression('github.event.pull_request.changed_files'),
				},
				run: script(
					'set -euo pipefail',
					'paths="$(bun scripts/ci/e2e-plan.mjs impact)"',
					`printf 'paths=%s\\n' "$paths" >> "$GITHUB_OUTPUT"`,
				),
			},
		],
		'changes steps',
	);
}

function assertGatedJobs(jobs) {
	for (const jobId of GATED_JOBS) {
		const job = asRecord(jobs[jobId], jobId);
		const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
		if (!needs.includes('changes')) {
			fail(`${jobId}.needs must include "changes", got ${JSON.stringify(job.needs)}`);
		}
		// The two report mergers keep `!cancelled()` so a FAILING lane's blob still
		// reaches the merged report; every other gated job carries the bare gate.
		const expected = jobId.startsWith('merge-') ? MERGE_GATE : CODE_GATE;
		assertExact(job.if, expected, `${jobId} change gate`);
	}
}

function assertPackageSplit(root, backendSteps) {
	const packages = root.jobs['package-contracts'];
	assertExact(root.env.NODE_VERSION, '26', 'Build Check Node pin');
	assertExact(root.defaults, undefined, 'Build Check defaults');
	assertExact(packages.defaults, undefined, 'package-contracts defaults');
	for (const id of ['test-be', 'package-contracts']) {
		const job = root.jobs[id];
		assertExact(job['runs-on'], 'ubuntu-latest', `${id} runner`);
		assertExact(job['continue-on-error'], undefined, `${id} failure policy`);
	}

	const setup = [
		{
			name: 'Checkout CeraUI',
			uses: 'actions/checkout@v7',
			with: { path: 'CeraUI', 'fetch-depth': 0 },
		},
		{
			name: 'Setup Node.js',
			uses: 'actions/setup-node@v7',
			with: { 'node-version': expression('env.NODE_VERSION') },
		},
		{
			name: 'Setup Bun',
			uses: sharedBun,
			with: { 'bun-version': '1.5.0', 'no-cache': true },
		},
		{
			name: 'Cache Bun install',
			uses: 'actions/cache/restore@v6',
			with: {
				path: '~/.bun/install/cache',
				key: `${expression('runner.os')}-bun-store-${expression("hashFiles('CeraUI/bun.lock')")}`,
				'restore-keys': `${expression('runner.os')}-bun-store-\n`,
			},
		},
	];
	const install = {
		name: 'Install dependencies',
		'working-directory': 'CeraUI',
		run: 'bun install --frozen-lockfile',
	};
	assertList(backendSteps.slice(0, setup.length + 1), [...setup, install], 'test-be setup');
	if (
		backendSteps.some(
			(step) =>
				step.with?.path === '/var/lib/gems' ||
				/ruby|fpm|release-package-contracts/iu.test(step.run),
		)
	) {
		fail('test-be must not run packaging');
	}
	assertList(
		packages.steps,
		[
			...setup,
			{
				name: 'Cache Ruby gems (fpm)',
				uses: 'actions/cache/restore@v6',
				with: {
					path: '/var/lib/gems',
					key: `${expression('runner.os')}-ruby-gems-fpm-v1`,
					'restore-keys': `${expression('runner.os')}-ruby-gems-fpm-\n`,
				},
			},
			{
				name: 'Install Ruby and FPM',
				run: 'sudo apt-get update\nsudo apt-get install -y ruby-dev gcc g++\nsudo gem install --no-document fpm\n',
			},
			install,
			{
				name: 'Enable unprivileged user namespaces for package fixtures',
				run: 'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0',
			},
			{
				name: 'Release/package contract gate',
				'working-directory': 'CeraUI',
				run: 'bun run test:release-package-contracts',
			},
			{
				name: 'ARM64 package proof',
				if: expression("github.event_name == 'pull_request'"),
				'working-directory': 'CeraUI',
				run: 'bash scripts/ci/verify-arm64-package.sh',
			},
		],
		'package-contracts.steps',
	);
}

function assertSummary(finalTest) {
	assertExact(finalTest.if, expression('always()'), 'test summary condition');
	assertExact(finalTest.defaults, undefined, 'test summary defaults');
	assertExact(finalTest['continue-on-error'], undefined, 'test job failure policy');
	assertList(finalTest.needs, SUMMARY_NEEDS, 'test.needs');
	const steps = stepsOf(finalTest, 'test');
	assertExact(steps.length, 1, 'test summary step count');
	const verify = findStep(steps, 'Verify every gated job reported', 'test');
	assertExact(verify.if, undefined, 'test summary step condition');
	assertExact(verify['continue-on-error'], undefined, 'test summary failure policy');
	assertExact(verify.shell, undefined, 'test summary shell');
	const env = asRecord(verify.env, 'test summary env');
	assertExact(
		env.CODE_CHANGED,
		expression('needs.changes.outputs.code'),
		'test summary code input',
	);
	assertExact(
		env.VISUAL_CHANGED,
		expression('needs.changes.outputs.visual'),
		'test summary visual input',
	);
	// A result this step never reads is a job whose failure it cannot see.
	const results = SUMMARY_NEEDS.map((jobId) => {
		const reference = /^[A-Za-z_][A-Za-z0-9_]*$/u.test(jobId)
			? `needs.${jobId}.result`
			: `needs['${jobId}'].result`;
		return `${jobId}=${expression(reference)}`;
	});
	assertExact(env.RESULTS, results.join(' '), 'test summary results');
	assertIncludes(
		String(verify.run),
		`if [ -n "${shellVar('failed')}" ]; then`,
		'test summary failure branch',
	);
	assertIncludes(
		String(verify.run),
		`if [ "${shellVar('CODE_CHANGED')}" = "true" ]; then`,
		'test summary code branch',
	);
	assertIncludes(
		String(verify.run),
		`echo "::error::code changed but these jobs skipped:${shellVar('skipped')}"`,
		'test summary unexplained-skip branch',
	);
}

function assertVisualLane(jobs) {
	const outputs = asRecord(jobs.changes.outputs, 'changes.outputs');
	assertExact(
		outputs.visual,
		expression("steps.filter.outputs.code == 'true' && steps.visual.outputs.visual == 'true'"),
		'changes visual output',
	);
	assertExact(
		outputs.snapshots,
		expression('steps.visual.outputs.snapshots_files'),
		'changes snapshots output',
	);
	const filter = findStep(stepsOf(jobs.changes, 'changes'), 'Detect visual inputs', 'changes');
	assertExact(filter.id, 'visual', 'visual filter id');
	assertExact(filter.uses, 'dorny/paths-filter@v4', 'visual filter action');
	const filterWith = withValues(filter, 'visual filter');
	assertExact(filterWith['predicate-quantifier'] ?? 'some', 'some', 'visual OR quantifier');
	assertExact(filterWith['list-files'], 'json', 'visual snapshot filenames');
	const scopes = asRecord(YAML.parse(String(filterWith.filters)), 'visual scopes');
	assertList(Object.keys(scopes), ['visual', 'snapshots', 'all'], 'visual scope names');
	assertList(scopes.all, ['**'], 'changes all paths');
	assertList(scopes.snapshots, ['apps/frontend/tests/e2e/**/*-snapshots/*.png'], 'snapshot scope');
	if (asList(scopes.visual, 'visual paths').some((pattern) => pattern.startsWith('!'))) {
		fail('visual paths must be a positive OR list');
	}

	const visual = asRecord(jobs['test-visual'], 'test-visual');
	assertList(visual.needs, ['changes', 'setup-e2e'], 'test-visual.needs');
	assertExact(visual.if, expression("needs.changes.outputs.visual == 'true'"), 'test-visual scope');
	assertExact(visual['timeout-minutes'], 15, 'test-visual timeout');
	assertExact(visual['continue-on-error'], undefined, 'test-visual failure policy');
	const container = asRecord(visual.container, 'test-visual.container');
	if (
		!/^mcr\.microsoft\.com\/playwright:v\d+\.\d+\.\d+-noble@sha256:[a-f0-9]{64}$/u.test(
			container.image,
		)
	) {
		fail('test-visual requires a digest-pinned Playwright image');
	}
	assertExact(
		container.options,
		'--platform=linux/amd64 --ipc=host --init',
		'test-visual container options',
	);
	const env = asRecord(visual.env, 'test-visual.env');
	assertExact(env.CI, 'true', 'test-visual CI before startup');
	assertExact(env.TZ, 'UTC', 'test-visual timezone');
	assertExact(env.LANG, 'C.UTF-8', 'test-visual locale');
	assertExact(
		env.CHANGED_SNAPSHOTS,
		expression('needs.changes.outputs.snapshots'),
		'test-visual snapshot input',
	);
	assertExact(env.PLAYWRIGHT_BROWSERS_PATH, '/ms-playwright', 'test-visual image browsers');
	const steps = stepsOf(visual, 'test-visual');
	// setup-bun needs unzip, which the image omits; it must exist before that step.
	const bootstrap = findStep(steps, 'Visual container bootstrap', 'test-visual');
	assertExact(steps.indexOf(bootstrap), 0, 'test-visual bootstrap position');
	assertExact(bootstrap['working-directory'], '.', 'test-visual bootstrap directory');
	for (const command of [
		'apt-get install -y --no-install-recommends unzip',
		'git config --global --add safe.directory "$GITHUB_WORKSPACE/CeraUI"',
	]) {
		assertIncludes(bootstrap.run, command, 'test-visual bootstrap');
	}
	const identity = findStep(steps, 'Visual rendering identity', 'test-visual');
	assertIncludes(
		identity.run,
		'test "$(bun pm cache)" = "$HOME/.bun/install/cache"',
		'test-visual Bun cache path',
	);
	assertIncludes(identity.run, 'chromium.executablePath()', 'test-visual image browser');
	assertExact(
		findStep(steps, 'Visual Node.js', 'test-visual').with['node-version'],
		expression('env.NODE_VERSION'),
		'test-visual Node',
	);
	assertExact(
		findStep(steps, 'Visual Bun', 'test-visual').with['bun-version'],
		'1.5.0',
		'test-visual Bun',
	);
	const cache = findStep(steps, 'Visual Bun cache', 'test-visual');
	assertExact(cache.uses, 'actions/cache@v6', 'test-visual dependency cache');
	assertExact(cache.with.path, '~/.bun/install/cache', 'test-visual cache path');
	assertExact(
		findStep(steps, 'Visual dependencies', 'test-visual').run,
		'bun install --frozen-lockfile',
		'test-visual frozen install',
	);
	for (const [name, artifact] of [
		['Visual frontend artifact', 'frontend-dist'],
		['Visual sender artifact', SRTLA_RUNTIME_ARTIFACT],
	]) {
		const download = findStep(steps, name, 'test-visual');
		assertExact(download.uses, 'actions/download-artifact@v8', 'test-visual artifact action');
		assertExact(download.with.name, artifact, 'test-visual artifact');
	}
	if (
		steps.some((step) =>
			/install-browser|install-deps|playwright install/u.test(String(step.run ?? '')),
		)
	) {
		fail('test-visual must use the image browsers and system libraries');
	}
	const compare = findStep(steps, 'Visual comparisons', 'test-visual');
	assertExact(compare.if, undefined, 'test-visual comparison condition');
	assertExact(compare.run, 'bash scripts/ci/run-visual-pr.sh', 'test-visual comparison command');
	assertExact(compare['continue-on-error'], undefined, 'test-visual comparison failure policy');
	const upload = findStep(steps, 'Visual artifacts', 'test-visual');
	assertExact(upload.if, 'always()', 'test-visual artifact condition');
	assertExact(upload.uses, 'actions/upload-artifact@v7', 'test-visual artifact action');
	assertExact(upload.with.path, 'CeraUI/apps/frontend/test-results/', 'test-visual artifact path');
}

function assertFrontendShards(frontendTest, mergeFe, guardrails) {
	assertExact(frontendTest.name, `FE unit shard ${FE_SHARD_SPEC}`, 'test-fe job name');
	assertExact(frontendTest['timeout-minutes'], 15, 'test-fe timeout');
	const strategy = asRecord(frontendTest.strategy, 'test-fe.strategy');
	assertExact(strategy['fail-fast'], false, 'test-fe fail-fast');
	assertList(
		asRecord(strategy.matrix, 'test-fe.strategy.matrix').shard,
		FE_SHARDS,
		'test-fe matrix.shard',
	);
	assertExact(
		asRecord(frontendTest.env, 'test-fe.env').VITEST_SHARD,
		FE_SHARD_SPEC,
		'test-fe VITEST_SHARD',
	);

	const feSteps = stepsOf(frontendTest, 'test-fe');
	const unit = findStep(feSteps, 'Unit tests (vitest shard)', 'test-fe');
	assertExact(unit.run, 'bun run --filter frontend test:ci-shard', 'test-fe shard command');

	// A blob written under a dot-directory is invisible to upload-artifact without
	// `include-hidden-files`, and a silently empty upload would shrink the merged
	// report while every job stayed green — so both flags are asserted, not assumed.
	const upload = findStep(feSteps, 'Upload vitest blob report', 'test-fe');
	assertExact(upload.uses, 'actions/upload-artifact@v7', 'test-fe blob upload action');
	assertExact(upload.if, expression('!cancelled()'), 'test-fe blob upload condition');
	const uploadWith = withValues(upload, 'test-fe blob upload');
	assertExact(uploadWith.name, FE_BLOB_ARTIFACT, 'test-fe blob artifact name');
	assertExact(uploadWith.path, `CeraUI/${FE_BLOB_DIR}`, 'test-fe blob artifact path');
	assertExact(uploadWith['include-hidden-files'], true, 'test-fe blob hidden files');
	assertExact(uploadWith['if-no-files-found'], 'error', 'test-fe blob missing-file policy');
	assertExact(uploadWith['retention-days'], 1, 'test-fe blob artifact retention');

	assertExact(mergeFe.needs, 'test-fe', 'merge-fe-reports.needs');
	const mergeSteps = stepsOf(mergeFe, 'merge-fe-reports');
	const download = findStep(mergeSteps, 'Download vitest blob reports', 'merge-fe-reports');
	assertExact(download.uses, 'actions/download-artifact@v8', 'merge-fe-reports download action');
	const downloadWith = withValues(download, 'merge-fe-reports download');
	assertExact(downloadWith.pattern, 'vitest-blob-*', 'merge-fe-reports download pattern');
	assertExact(downloadWith['merge-multiple'], true, 'merge-fe-reports merge-multiple');
	assertExact(downloadWith.path, `CeraUI/${FE_BLOB_DIR}`, 'merge-fe-reports download path');
	assertExact(
		findStep(mergeSteps, 'Merge vitest reports', 'merge-fe-reports').run,
		'bun run --filter frontend test:ci-merge',
		'merge-fe-reports merge command',
	);

	// Every guardrail the pre-shard `test-fe` owned has to survive the split; the
	// preflight in particular is no longer chained by any command CI runs.
	const guardSteps = stepsOf(guardrails, 'guardrails');
	assertExact(
		findStep(guardSteps, 'Build Check workflow shape gate', 'guardrails').run,
		'bun run test:build-check-shape',
		'shape gate command',
	);
	assertExact(
		findStep(guardSteps, 'Input-picker hardware preflight', 'guardrails').run,
		'bun run --filter frontend test:hardware-preflight',
		'guardrails hardware preflight command',
	);
	assertExact(
		findStep(
			guardSteps,
			'Tech-debt register gate (validator unit tests + live register check)',
			'guardrails',
		)['working-directory'],
		'CeraUI',
		'guardrails tech-debt working directory',
	);
	// Matched on the grep they run, not on their step names: the `#nav-tab-` step's
	// unquoted name is truncated at the `#` by YAML, so a name match would encode
	// that accident as the contract.
	for (const [pattern, label] of [
		['page\\.screenshot\\(|toHaveScreenshot\\(', 'screenshot'],
		['waitForTimeout|page\\.waitFor\\(', 'waitForTimeout'],
		['#nav-tab-', 'nav-tab selector'],
	]) {
		const matches = guardSteps.filter((step) => String(step.run ?? '').includes(pattern));
		assertExact(matches.length, 1, `guardrails ${label} guard step count`);
	}
}

export function assertBuildCheckContract(source) {
	const shared = YAML.parse(
		readFileSync(new URL('../../.github/workflows/shared-tests.yml', import.meta.url), 'utf8'),
	);
	assertList([shared.permissions], [{ contents: 'read' }], 'shared permissions');
	assertList([shared.env], [{ NODE_VERSION: '26' }], 'shared runtime');
	assertExact(shared.defaults, undefined, 'shared defaults');
	assertList(Object.keys(shared.jobs).sort(), [...SHARED_JOBS, 'verify'].sort(), 'shared jobs');
	const root = YAML.parse(source);
	for (const id of Object.keys(shared.jobs))
		assertExact(root.jobs[id], undefined, `duplicate ${id}`);
	Object.assign(root.jobs, shared.jobs);
	return assertBuildCheckGraph(root);
}

export function assertBuildCheckGraph(document) {
	const root = asRecord(document, 'workflow');
	const jobs = asRecord(root.jobs, 'workflow.jobs');
	const setup = asRecord(jobs['setup-e2e'], 'setup-e2e');
	const e2e = asRecord(jobs['test-e2e'], 'test-e2e');
	const finalTest = asRecord(jobs.test, 'test');
	const frontendTest = asRecord(jobs['test-fe'], 'test-fe');
	const mergeFrontend = asRecord(jobs['merge-fe-reports'], 'merge-fe-reports');
	const guardrails = asRecord(jobs.guardrails, 'guardrails');
	const backendTest = asRecord(jobs['test-be'], 'test-be');
	const setupSteps = stepsOf(setup, 'setup-e2e');
	const e2eSteps = stepsOf(e2e, 'test-e2e');
	const backendSteps = stepsOf(backendTest, 'test-be');

	assertList(e2e.needs, ['changes', 'setup-e2e'], 'test-e2e.needs');
	const matrix = asRecord(
		asRecord(e2e.strategy, 'test-e2e.strategy').matrix,
		'test-e2e.strategy.matrix',
	);
	assertList(Object.keys(matrix), ['include'], 'test-e2e matrix keys');
	assertList(matrix.include, E2E_MATRIX, 'test-e2e matrix.include');
	assertExact(
		asRecord(e2e.env, 'test-e2e.env').TOTAL_SHARDS,
		matrixTotal,
		'test-e2e total shard environment',
	);
	assertExact(
		e2e.name,
		`E2E (${matrixProject} shard ${matrixShard}/${matrixTotal})`,
		'test-e2e job name',
	);

	const setupDeps = setupSteps.filter((step) =>
		String(step.run ?? '').includes('test:e2e:install-deps'),
	);
	assertExact(setupDeps.length, 0, 'setup-e2e install-deps step count');
	const laneDeps = e2eSteps.filter((step) =>
		String(step.run ?? '').includes('test:e2e:install-deps'),
	);
	assertExact(laneDeps.length, 1, 'test-e2e install-deps step count');
	assertExact(laneDeps[0].if, undefined, 'test-e2e install-deps condition');
	assertBrowserCache(setupSteps, 'setup-e2e');
	assertBrowserCache(e2eSteps, 'test-e2e');
	assertSrtlaRuntime(setupSteps, e2eSteps, backendSteps);
	const catalogs = findStep(e2eSteps, 'Generate source component catalogs', 'test-e2e');
	assertExact(catalogs.if, undefined, 'test-e2e catalog generation condition');
	assertExact(catalogs['working-directory'], 'CeraUI', 'test-e2e catalog working directory');
	assertExact(
		catalogs.run,
		'bun run --filter @ceraui/i18n generate:i18n',
		'test-e2e catalog generation command',
	);
	assertStepOrder(
		e2eSteps,
		'Install dependencies',
		'Generate source component catalogs',
		'test-e2e',
	);
	assertStepOrder(e2eSteps, 'Generate source component catalogs', 'Start E2E servers', 'test-e2e');
	const startServers = findStep(e2eSteps, 'Start E2E servers', 'test-e2e');
	const seedAuth = findStep(e2eSteps, 'Seed E2E auth state', 'test-e2e');
	assertExact(
		seedAuth.run,
		'E2E_PASSWORD=12345678 bun run scripts/ci/seed-e2e-auth.ts',
		'test-e2e auth seed command',
	);
	assertStepOrder(e2eSteps, 'Seed E2E auth state', 'Start E2E servers', 'test-e2e');
	assertIncludes(
		startServers.run,
		'bun run --filter frontend preview -- --host 127.0.0.1 --port 6173',
		'test-e2e frontend production preview command',
	);
	if (String(startServers.run).includes('bun run --filter frontend dev')) {
		fail('test-e2e frontend startup must not use the Vite dev server');
	}

	const frontendDownload = findStep(e2eSteps, 'Download frontend dist', 'test-e2e');
	assertExact(
		frontendDownload.uses,
		'actions/download-artifact@v8',
		'test-e2e frontend download action',
	);
	const serviceContract = findStep(backendSteps, 'Mock device attach service contract', 'test-be');
	assertExact(
		serviceContract.run,
		'bun run test:service-contract',
		'test-be service contract command',
	);

	assertChangesGate(jobs);
	assertGatedJobs(jobs);
	assertExact(jobs['shared-tests'].uses, './.github/workflows/shared-tests.yml', 'shared workflow');
	assertExact(jobs['shared-tests'].needs, 'changes', 'shared-tests.needs');
	for (const id of SHARED_JOBS) {
		const job = asRecord(jobs[id], id);
		assertExact(
			job.if,
			id === 'merge-fe-reports' ? expression('!cancelled()') : undefined,
			`${id} change gate`,
		);
		assertExact(job['continue-on-error'], undefined, `${id} failure policy`);
		assertExact(findStep(job.steps, 'Setup Bun', id).uses, sharedBun, `${id} setup-bun pin`);
		if (id !== 'merge-fe-reports') assertExact(job.needs, undefined, `${id}.needs`);
	}
	assertList(jobs.verify.needs, SHARED_JOBS, 'verify.needs');
	assertExact(jobs.verify.if, expression('always()'), 'verify condition');
	assertPackageSplit(root, backendSteps);
	assertVisualLane(jobs);
	assertSummary(finalTest);
	assertFrontendShards(frontendTest, mergeFrontend, guardrails);
	assertBrowserGraph(root);
	return root;
}

if (import.meta.main && process.argv[2] === '--lane') {
	await checkLane();
} else if (import.meta.main) {
	const target =
		process.argv[2] ?? new URL('../../.github/workflows/build-check.yml', import.meta.url);
	assertBuildCheckContract(await file(target).text());
	process.stdout.write(`PASS: semantic Build Check contract (${String(target)})\n`);
}
