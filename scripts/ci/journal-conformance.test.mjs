import { expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { file, spawn, spawnSync, YAML } from 'bun';

const expression = (body) => `${'$' + '{{'} ${body} }}`;
const pullScript = fileURLToPath(new URL('./pull-image.sh', import.meta.url));
const observed500 =
	'Error response from daemon: error from registry: failed to resolve reference "docker.io/library/debian:trixie": failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 500 Internal Server Error';

// Each fake docker call answers with the next `exit|message` reply; fake sleep records its delay.
function pull(replies) {
	const dir = mkdtempSync(join(tmpdir(), 'pull-image-'));
	try {
		mkdirSync(join(dir, 'bin'));
		mkdirSync(join(dir, 'tmp'));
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
			env: {
				...process.env,
				PATH: `${dir}/bin:${process.env.PATH}`,
				FAKE_DIR: dir,
				TMPDIR: join(dir, 'tmp'),
			},
		});
		const lines = (name) =>
			existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n') : [];
		return {
			exitCode: result.exitCode,
			stderr: result.stderr.toString(),
			calls: lines('calls'),
			sleeps: lines('sleeps'),
			temps: readdirSync(join(dir, 'tmp')),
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
		[125, observed500],
		[0, 'Status: Downloaded newer image for debian:trixie'],
	]);
	expect(result.exitCode).toBe(125);
	expect(result.calls).toHaveLength(3);
	expect(result.sleeps).toEqual(['2', '4']);
	expect(result.temps).toEqual([]);
});

test('the trixie pull fails at once on any other error', () => {
	for (const message of [
		'Error response from daemon: toomanyrequests: You have reached your pull rate limit.',
		'Error response from daemon: manifest for debian:trixie not found: manifest unknown',
		'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io: no such host',
		'unexpected status from POST request to https://auth.docker.io/token: 501 Not Implemented',
		'failed to register layer: write /var/lib/docker/overlay2/1e5030b2c4a8/diff/usr/bin/perl: no space left on device',
		'Error response from daemon: mirror.gcr.io: 503 Service Unavailable, fell back to docker.io: manifest for debian:trixie not found: manifest unknown',
		'unexpected status from POST request to https://auth.docker.io/token: 5500 Internal Server Error',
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

test('the trixie pull prints the output of a successful pull', () => {
	const result = pull([[0, 'Status: Downloaded newer image for debian:trixie']]);
	expect(result.exitCode).toBe(0);
	expect(result.calls).toEqual(['pull debian:trixie']);
	expect(result.sleeps).toEqual([]);
	expect(result.stderr).toContain('Status: Downloaded newer image for debian:trixie');
	expect(result.temps).toEqual([]);
});

test('the trixie pull streams docker output while the pull is still running', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pull-image-'));
	try {
		mkdirSync(join(dir, 'bin'));
		// The fake pull prints its first progress line, then holds until the test closes its stdin.
		writeFileSync(
			join(dir, 'bin/docker'),
			'#!/bin/bash\necho "trixie: Pulling from library/debian"\ncat > /dev/null\necho "Status: Downloaded newer image for debian:trixie"\n',
			{ mode: 0o755 },
		);
		const proc = spawn(['bash', pullScript, 'debian:trixie'], {
			env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` },
			stdin: 'pipe',
			stderr: 'pipe',
		});
		let held = true;
		const release = () => {
			if (held) {
				held = false;
				proc.stdin.end();
			}
		};
		// Bounds only the failing case: a buffering script prints nothing until the pull ends.
		const bound = setTimeout(release, 10_000);
		let streamed = false;
		let stderr = '';
		const decoder = new TextDecoder();
		for await (const chunk of proc.stderr) {
			stderr += decoder.decode(chunk, { stream: true });
			if (held && stderr.includes('trixie: Pulling from library/debian')) {
				streamed = true;
				release();
			}
		}
		clearTimeout(bound);
		expect(streamed).toBe(true);
		expect(await proc.exited).toBe(0);
		expect(stderr).toContain('Status: Downloaded newer image for debian:trixie');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 20_000);
