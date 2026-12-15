import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { YAML } from 'bun';
import { assertBuildCheckContract } from './build-check-contract.mjs';

export const images = {
	ubuntu: null,
	microsoft:
		'mcr.microsoft.com/playwright:v1.65.0-noble@sha256:f6fe3cf9a493670b9a20f33597a807262abb25c40c31839ba4ac1dbc51fe7366',
	chialab:
		'ghcr.io/chialab/playwright-browser:chromium-1.65.0@sha256:6a733f3fce70a892c9059e4ec6350cbc3f7eaaa5e9cb54e665f7c3b19eb3bf8c',
};
export const mixed = [
	'apps/frontend/src/main/dialogs/WifiNetworkList.svelte',
	'apps/frontend/tests/e2e/wifi-surface.spec.ts',
];
export const broad = [...mixed, 'packages/rpc/package.json'];
export const workflow = '.github/workflows/ci-trial.yml';
export const candidate = '.github/workflows/build-check.yml';
const expression = (body) => `\${{ ${body} }}`;

// sh can bootstrap even a missing bash. Never run this on the host.
const bootstrap = `set -eu
date -u +%s%3N
test "$(id -u)" = 0
test "$(uname -m)" = x86_64
set --
for tool in git bash curl tar zstd unzip; do
  command -v "$tool" || set -- "$@" "$tool"
done
test -s /etc/ssl/certs/ca-certificates.crt || set -- "$@" ca-certificates
if [ "$#" -gt 0 ]; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"
fi
for tool in git bash curl tar zstd unzip; do command -v "$tool"; done
test -s /etc/ssl/certs/ca-certificates.crt
test -w "$GITHUB_WORKSPACE"
GIT_MASTER=1 git config --global --add safe.directory "$GITHUB_WORKSPACE/CeraUI"
date -u +%s%3N`;

const probe = `set -euo pipefail
test "$(node -p 'process.versions.node.split(".")[0]')" = 26
node --version
test "$(command -v bun)" = "$HOME/.bun/bin/bun"
test "$(bun --version)" = 1.4.5
test "$(bun pm cache)" = "$HOME/.bun/install/cache"
test -w .
test -w "$HOME"
test "$PLAYWRIGHT_BROWSERS_PATH" = /ms-playwright
test "$TZ:$LANG:$LC_ALL" = UTC:C.UTF-8:C.UTF-8
fonts="$(fc-list | sort)"
test -n "$fonts"
printf '%s\\n' "$fonts" | sha256sum
ldd --version
cd apps/frontend
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { accessSync, constants, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
assert.equal(require('@playwright/test/package.json').version, '1.65.0');
const { chromium } = require('@playwright/test');
const path = realpathSync(chromium.executablePath());
assert(path.startsWith('/ms-playwright/chromium-1254/'));
accessSync(path, constants.X_OK);
const browser = await chromium.launch({ headless: true });
try {
  console.log(path, browser.version());
  assert.equal(browser.version(), '158.0.8127.18');
} finally {
  await browser.close();
}
NODE`;

function containerize(job, arm, visual) {
	job.container = { image: images[arm], options: visual.container.options };
	job.defaults = { run: { shell: 'bash' } };
	for (const key of ['TZ', 'LANG', 'LC_ALL', 'PLAYWRIGHT_BROWSERS_PATH'])
		job.env[key] = visual.env[key];
	const prefix = `trial-${arm}-${images[arm].split('@sha256:')[1]}-bun-`;
	const cache = job.steps.find((s) => s.name === 'Cache Bun install');
	cache.with.key = `${prefix}\${{ hashFiles('CeraUI/bun.lock') }}`;
	cache.with['restore-keys'] = prefix;
	job.steps.unshift({ name: 'Trial bootstrap', shell: 'sh', run: bootstrap });
	job.steps = job.steps.flatMap((step) => {
		switch (step.name) {
			case 'Install Playwright system dependencies':
			case 'Resolve Playwright browser version':
			case 'Cache Playwright browsers':
				return [];
			case 'Install Playwright browsers':
				return [{ name: 'Trial browser identity', 'working-directory': 'CeraUI', run: probe }];
			default:
				return [step];
		}
	});
}

function instrument(jobs, arm, native) {
	const setup = jobs['setup-e2e'];
	const lane = jobs['test-e2e'];
	const merge = jobs['merge-e2e-reports'];
	if (!native)
		setup.steps.push({
			name: 'Trial verify impact fixtures',
			'working-directory': 'CeraUI',
			env: { SHARED: JSON.stringify(broad) },
			run: `bun -e '
import assert from "node:assert/strict";
import { plan, readCosts } from "./scripts/ci/e2e-plan.mjs";
const input = await Bun.file("apps/frontend/test-results/EXPECTED.json").json();
for (const project of ["desktop", "mobile"]) {
  const costs = readCosts();
  const result = plan(input[project], costs, JSON.parse(process.env.E2E_IMPACT));
  assert(result.predicted.includes("apps/frontend/tests/e2e/wifi-surface.spec.ts"));
  assert(result.lanes.some(l => l.priority.length && l.remainder.length));
  assert.equal(input.plans[project + "-1"].planDigest, result.planDigest);
  const shared = plan(input[project], costs, JSON.parse(process.env.SHARED));
  assert.equal(shared.mode, "balanced");
  assert.equal(shared.predicted, null);
}'`,
		});
	// The runner creates Initialize containers (including its timestamped pull)
	// before any user step. Preserve those boundaries in the hosted job export.
	lane.steps.push({
		name: 'Trial first browser test',
		if: expression('!cancelled()'),
		'working-directory': 'CeraUI',
		run: `set -euo pipefail
cd apps/frontend/test-results
test -f "backend-$PROJECT-$SHARD.log"
test -f "vite-preview-$PROJECT-$SHARD.log"
bun -e '
const { times } = await Bun.file(process.argv[1]).json();
const first = Math.min(...times.filter(t => t.status !== "skipped").map(t => t.start));
if (!Number.isSafeInteger(first)) throw new Error("missing first test");
console.log("firstMs=" + first);
' "shadow-$PROJECT-$SHARD-of-$TOTAL_SHARDS.json" | tee -a "$GITHUB_OUTPUT"`,
	});
	merge.steps.push(
		{
			name: 'Trial receipt',
			'working-directory': 'CeraUI',
			if: expression('!cancelled()'),
			run: `set -euo pipefail
test -s apps/frontend/playwright-report/index.html
tree="$(GIT_MASTER=1 git ls-files -s -z -- . ':(exclude)${workflow}' | sha1sum | cut -d' ' -f1)"
digest="$(sha256sum ${workflow} | cut -d' ' -f1)"
printf '{"arm":"${arm}","native":${native},"appTree":"%s","workflow":"%s"}\\n' "$tree" "$digest" > apps/frontend/test-results/trial.json`,
		},
		{
			name: 'Trial evidence',
			if: expression('!cancelled()'),
			uses: merge.steps.find((s) => s.name === 'Upload merged E2E report').uses,
			with: {
				name: `trial-${expression('github.run_id')}-${expression('github.run_attempt')}`,
				path: ['trial.json', 'EXPECTED.json', 'verified/merged.json', 'verified/*/lane.json']
					.map((path) => `CeraUI/apps/frontend/test-results/${path}`)
					.join('\n'),
				'if-no-files-found': 'error',
				'retention-days': 7,
			},
		},
	);
}

export function generate(source, options) {
	const { branch, arm, native = false, ...unknown } = options;
	assert.deepEqual(unknown, {});
	assert.match(branch, /^[a-zA-Z0-9_][\w.-]*(?:\/[\w-][\w.-]*)*$/u);
	assert(!branch.includes('..') && !/(\.lock|\.)(\/|$)/u.test(branch) && branch !== 'main');
	assert(typeof arm === 'string' && Object.hasOwn(images, arm), 'invalid arm');
	assert(typeof native === 'boolean' && (!native || arm === 'ubuntu'));
	const { jobs, env, concurrency } = assertBuildCheckContract(source);
	assert.deepEqual(concurrency, {
		group: `${expression('github.workflow')}-${expression('github.ref')}`,
		'cancel-in-progress': true,
	});
	const visual = jobs['test-visual'];
	assert.equal(visual.container.image, images.microsoft);
	const setup = jobs['setup-e2e'];
	const lane = jobs['test-e2e'];
	const merge = jobs['merge-e2e-reports'];
	const changes = {
		name: jobs.changes.name,
		'runs-on': jobs.changes['runs-on'],
		outputs: { code: 'true', visual: 'true', snapshots: '[]', impact: JSON.stringify(mixed) },
		steps: [{ name: 'Trial scope', run: 'echo "code=true visual=true"' }],
	};
	for (const job of [setup, lane, merge]) {
		if (images[arm] && job !== merge) containerize(job, arm, visual);
		else job.steps.unshift({ name: 'Trial unzip', run: 'command -v unzip' });
		if (native) {
			// Exercise the unmodified missing-calibration path on disposable runners.
			const index = job.steps.findIndex((step) => step.name === 'Install dependencies');
			job.steps.splice(index + 1, 0, {
				name: 'Trial native control',
				'working-directory': 'CeraUI',
				run: 'mv scripts/ci/e2e-costs.json "$RUNNER_TEMP/trial-costs.json"',
			});
		} else {
			for (const step of job.steps) {
				if (step.run)
					step.run = step.run.replace(
						'bun scripts/ci/run-e2e-lane.mjs',
						'GITHUB_EVENT_NAME=pull_request bun scripts/ci/run-e2e-lane.mjs',
					);
			}
		}
	}
	instrument(jobs, arm, native);
	const result = {
		name: 'CeraUI browser trial',
		on: { push: { branches: [branch] } },
		permissions: { contents: 'read' },
		concurrency,
		env,
		jobs: { changes, 'setup-e2e': setup, 'test-e2e': lane, 'merge-e2e-reports': merge },
	};
	const text = YAML.stringify(result, null, 2);
	assert.deepEqual(YAML.parse(text), result);
	assert(!/secrets[.[]|workflow_dispatch|pull_request_target/iu.test(text));
	return text;
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			branch: { type: 'string' },
			arm: { type: 'string' },
			native: { type: 'boolean' },
			output: { type: 'string' },
		},
	});
	const { output = workflow, ...options } = values;
	const text = generate(readFileSync(candidate, 'utf8'), options);
	writeFileSync(output, text, { flag: 'wx' });
}
