import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUBPROCESS_TIMEOUT_MS = 60_000;
// Let the helper report a killed subprocess before Bun kills the test itself.
const TEST_TIMEOUT_MS = SUBPROCESS_TIMEOUT_MS + 10_000;
const FRONTEND = path.join(REPO_ROOT, 'apps/frontend');
const ARTIFACTS = [
	path.join(FRONTEND, 'test-results/input-picker-hardware.json'),
	path.join(FRONTEND, 'input-picker-hardware-report.json'),
	path.join(FRONTEND, 'test-results/input-picker-rock5b-hardware.json'),
	path.join(FRONTEND, 'input-picker-rock5b-report.json'),
];
const VALID_ENV = {
	CERAUI_INPUT_HARDWARE: '1',
	CERAUI_INPUT_HARDWARE_PASSWORD: '12345678',
	CERAUI_INPUT_HARDWARE_URL: 'http://192.0.2.1/',
	CERAUI_INPUT_PRIMARY_ID: 'video0',
	CERAUI_INPUT_TARGET_ID: 'video1',
};
const HARDWARE_ENV_NAMES = Object.keys(VALID_ENV);

let tempDir;
const previousArtifacts = new Map();

function seedArtifacts(reportPath) {
	for (const file of [...ARTIFACTS, reportPath]) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, '{"status":"stale"}\n', 'utf8');
	}
}

function assertArtifactsCleared(reportPath) {
	for (const file of [...ARTIFACTS, reportPath]) {
		assert.equal(fs.existsSync(file), false, `Stale artifact: ${file}`);
	}
}

function runDedicatedHardwareConfig(reportPath, hardwareEnv = {}, listOnly = false) {
	const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath };
	for (const name of HARDWARE_ENV_NAMES) delete env[name];
	Object.assign(env, hardwareEnv);

	const result = spawnSync(
		'bun',
		[
			'run',
			'--filter',
			'frontend',
			'test:e2e',
			'--',
			'--config=tests/e2e/playwright.hardware.config.ts',
			...(listOnly ? ['--list', '--reporter=line'] : ['--reporter=line,json']),
		],
		{ cwd: REPO_ROOT, encoding: 'utf8', env, timeout: SUBPROCESS_TIMEOUT_MS },
	);
	assert.ifError(result.error);
	assert.equal(result.signal, null, 'Hardware preflight subprocess terminated by signal');

	return {
		exitCode: result.status,
		output: `${result.stdout}\n${result.stderr}`,
	};
}

function runOrdinaryHardwareInventory(reportPath) {
	const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath };
	for (const name of HARDWARE_ENV_NAMES) delete env[name];
	env.CI = undefined;

	const result = spawnSync(
		'bun',
		[
			'run',
			'--filter',
			'frontend',
			'test:e2e',
			'--',
			'input-picker.spec.ts',
			'--project=desktop',
			'--list',
			'--reporter=line',
		],
		{ cwd: REPO_ROOT, encoding: 'utf8', env, timeout: SUBPROCESS_TIMEOUT_MS },
	);
	assert.ifError(result.error);
	assert.equal(result.signal, null, 'Hardware preflight subprocess terminated by signal');
	return result;
}

before(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ceraui-input-picker-gate-'));
	for (const file of ARTIFACTS) {
		if (fs.existsSync(file)) previousArtifacts.set(file, fs.readFileSync(file));
	}
});

after(() => {
	fs.rmSync(tempDir, { force: true, recursive: true });
	for (const file of ARTIFACTS) {
		if (previousArtifacts.has(file)) fs.writeFileSync(file, previousArtifacts.get(file));
		else fs.rmSync(file, { force: true });
	}
});

describe('input-picker dedicated hardware preflight', () => {
	it('exits nonzero when all hardware prerequisites are absent', {
		timeout: TEST_TIMEOUT_MS,
	}, () => {
		const reportPath = path.join(tempDir, 'no-env-report.json');
		const result = runDedicatedHardwareConfig(reportPath);

		assert.notEqual(result.exitCode, 0);
		assert.match(result.output, /HardwareInputPrerequisiteError/);
		assert.match(
			result.output,
			/NOT EXECUTED: the input-picker hardware gate requires CERAUI_INPUT_HARDWARE=1/,
		);
	});

	it('exits nonzero when any one hardware prerequisite is absent', {
		timeout: HARDWARE_ENV_NAMES.length * SUBPROCESS_TIMEOUT_MS + 10_000,
	}, () => {
		for (const missing of HARDWARE_ENV_NAMES) {
			const hardwareEnv = { ...VALID_ENV };
			delete hardwareEnv[missing];
			const reportPath = path.join(tempDir, `missing-${missing}.json`);
			const result = runDedicatedHardwareConfig(reportPath, hardwareEnv);

			assert.notEqual(result.exitCode, 0, `${missing} unexpectedly passed`);
			assert.match(result.output, /HardwareInputPrerequisiteError/);
		}
	});

	it('lists the hardware gate without leaving a pass or report', {
		timeout: TEST_TIMEOUT_MS,
	}, () => {
		const reportPath = path.join(tempDir, 'dedicated-stale-report.json');
		seedArtifacts(reportPath);
		const result = runDedicatedHardwareConfig(
			reportPath,
			{ ...VALID_ENV, CERAUI_INPUT_TARGET_ID: '/dev/video9' },
			true,
		);

		assert.equal(result.exitCode, 0, result.output);
		assert.match(result.output, /@hardware/);
		assertArtifactsCleared(reportPath);
	});

	it('removes stale pass and report artifacts before prerequisite failure', {
		timeout: TEST_TIMEOUT_MS,
	}, () => {
		const reportPath = path.join(tempDir, 'stale-report.json');
		seedArtifacts(reportPath);

		const result = runDedicatedHardwareConfig(reportPath);

		assert.notEqual(result.exitCode, 0);
		assertArtifactsCleared(reportPath);
	});

	it('ordinary inventory removes stale artifacts without requiring hardware', {
		timeout: TEST_TIMEOUT_MS,
	}, () => {
		const reportPath = path.join(tempDir, 'ordinary-stale-report.json');
		seedArtifacts(reportPath);

		const result = runOrdinaryHardwareInventory(reportPath);

		assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
		assertArtifactsCleared(reportPath);
	});
});
