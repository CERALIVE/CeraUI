import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { identity, writeReceipt } from './e2e-receipts.mjs';

// Playwright runs this module under Node, including during merge-reports.
export default class Reporter {
	rows = new Map();
	timings = [];
	pending = new Map();

	constructor() {
		const file = process.env.CERAUI_PARTITION;
		if (!file) return;
		const { tests, assigned } = JSON.parse(readFileSync(file, 'utf8'));
		const keep = new Set(assigned);
		this.preprocess = async ({ suite, testRun }) => {
			const all = suite.allTests();
			assert.deepEqual(all.map((t) => t.id).sort(), tests);
			testRun.skipSharding();
			for (const test of all) if (!keep.has(test.id)) testRun.exclude(test);
			this.partitioned = true;
		};
	}

	onBegin(config, suite) {
		// A merged report can contain several instances of the same project.
		const root = resolve(config.rootDir, '../../../..');
		for (const test of suite.allTests()) {
			this.rows.set(test, { ...identity(test, root), attempts: [] });
		}
	}

	onTestBegin(test, result) {
		const attempt = { retry: result.retry, started: true };
		const row = this.rows.get(test);
		const timing = {
			project: row.project,
			id: test.id,
			retry: result.retry,
			start: result.startTime.getTime(),
		};
		this.timings.push(timing);
		this.pending.set(result, { attempt, timing });
		row.attempts.push(attempt);
	}

	onTestEnd(test, result) {
		const row = this.rows.get(test);
		const { attempt, timing } = this.pending.get(result);
		timing.end = timing.start + result.duration;
		// A runtime test.fail() changes this attempt, not its declaration.
		timing.expectedStatus = test.expectedStatus;
		// Replay offsets even workerIndex -1. The verifier checks the original
		// ZIP for a workerless serial deferral or a reasoned runtime skip.
		const runtime = result.status === 'skipped' && row.expectedStatus !== 'skipped';
		const reason = runtime
			? (result.annotations.find((a) => a.type === 'skip' || a.type === 'fixme')?.description ??
				null)
			: null;
		Object.assign(attempt, { ended: true, status: result.status, reason });
		row.outcome = test.outcome();
		this.pending.delete(result);
	}

	onEnd({ status }) {
		assert.equal(this.pending.size, 0);
		assert(!process.env.CERAUI_PARTITION || this.partitioned, 'missing partition hook');
		writeReceipt(process.env.CERAUI_REPORT, {
			status,
			results: [...this.rows.values()],
			timings: this.timings,
		});
	}
}
