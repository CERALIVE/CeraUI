import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { file, spawnSync, YAML } from 'bun';

const expression = (body) => `${'$' + '{{'} ${body} }}`;
const pullScript = fileURLToPath(new URL('./pull-image.sh', import.meta.url));
const observed500 =
	'Error response from daemon: error from registry: failed to resolve reference "docker.io/library/debian:trixie": failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 500 Internal Server Error';

// Each fake docker call answers with the next `exit|message` reply; fake sleep records its delay.
function pull(replies) {
	const dir = mkdtempSync(join(tmpdir(), 'pull-image-'));
	try {
		mkdirSync(join(dir, 'bin'));
		writeFileSync(
			join(dir, 'bin/docker'),
			'#!/bin/bash\nprintf "%s\\n" "$*" >> "$FAKE_DIR/calls"\nreply="$(sed -n "$(wc -l < "$FAKE_DIR/calls")p" "$FAKE_DIR/replies")"\ncut -d"|" -f2- <<< "$reply" >&2\nexit "$(cut -d"|" -f1 <<< "$reply")"\n',
			{ mode: 0o755 },
		);
		writeFileSync(
			join(dir, 'bin/sleep'),
			'#!/bin/bash\nprintf "%s\\n" "$*" >> "$FAKE_DIR/sleeps"\n',
			{ mode: 0o755 },
		);
		writeFileSync(
			join(dir, 'replies'),
			replies.map(([code, text]) => `${code}|${text}\n`).join(''),
		);
		const result = spawnSync(['bash', pullScript, 'debian:trixie'], {
			env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, FAKE_DIR: dir },
		});
		const lines = (name) =>
			existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n') : [];
		return {
			exitCode: result.exitCode,
			stderr: result.stderr.toString(),
			calls: lines('calls'),
			sleeps: lines('sleeps'),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('journal conformance runs on code changes and its failures reach the required summary', async () => {
	const workflow = YAML.parse(
		await file(new URL('../../.github/workflows/build-check.yml', import.meta.url)).text(),
	);
	const job = workflow.jobs['journal-conformance'];
	expect(job).toBeDefined();
	expect(job.needs).toBe('changes');
	expect(job.if).toBe(expression("needs.changes.outputs.code == 'true'"));
	expect(job['runs-on']).toBe('ubuntu-latest');
	expect(job['timeout-minutes']).toBe(15);
	const prepare = job.steps.find((step) => step.name === 'Prepare Debian trixie image');
	expect(prepare.run).toBe('bash scripts/ci/pull-image.sh debian:trixie');
	expect(prepare['working-directory']).toBe('CeraUI');
	const run = job.steps.find((step) => step.name === 'Journal conformance');
	expect(job.steps.indexOf(prepare)).toBeLessThan(job.steps.indexOf(run));
	expect(run.run).toBe('bun run test:journal-conformance');
	expect(run['working-directory']).toBe('CeraUI');
	expect(run.if).toBeUndefined();
	expect(run['continue-on-error']).toBeUndefined();
	expect(workflow.jobs.test.needs).toContain('journal-conformance');
	expect(workflow.jobs.test.steps[0].env.RESULTS).toContain(
		`journal-conformance=${expression("needs['journal-conformance'].result")}`,
	);
});

test('the trixie pull retries a transient Docker Hub 5xx and then succeeds', () => {
	const result = pull([
		[1, observed500],
		[1, 'Error response from daemon: received unexpected HTTP status: 503 Service Unavailable'],
		[0, 'Status: Downloaded newer image for debian:trixie'],
	]);
	expect(result.exitCode).toBe(0);
	expect(result.calls).toEqual(['pull debian:trixie', 'pull debian:trixie', 'pull debian:trixie']);
	expect(result.sleeps).toEqual(['2', '4']);
	expect(result.stderr).toContain(observed500);
});

test('the trixie pull gives up after three 5xx attempts', () => {
	const result = pull([
		[1, 'unexpected status from HEAD request: 502 Bad Gateway'],
		[1, 'unexpected status from HEAD request: 504 Gateway Timeout'],
		[1, observed500],
		[0, 'Status: Downloaded newer image for debian:trixie'],
	]);
	expect(result.exitCode).toBe(1);
	expect(result.calls).toHaveLength(3);
	expect(result.sleeps).toEqual(['2', '4']);
});

test('the trixie pull fails at once on any other error', () => {
	for (const message of [
		'Error response from daemon: toomanyrequests: You have reached your pull rate limit.',
		'Error response from daemon: manifest for debian:trixie not found: manifest unknown',
		'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io: no such host',
		'unexpected status from POST request to https://auth.docker.io/token: 501 Not Implemented',
	]) {
		const result = pull([
			[1, message],
			[0, 'Status: Downloaded newer image for debian:trixie'],
		]);
		expect(result.exitCode).toBe(1);
		expect(result.calls).toEqual(['pull debian:trixie']);
		expect(result.sleeps).toEqual([]);
		expect(result.stderr).toContain(message);
	}
});
