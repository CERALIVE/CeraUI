import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { YAML } from 'bun';

function mapping(value: unknown): Record<string, unknown> {
	assert(value && typeof value === 'object' && !Array.isArray(value));
	return Object.fromEntries(Object.entries(value));
}

function checkReadOnly(value: unknown) {
	if (typeof value === 'string') {
		assert.doesNotMatch(value, /\bsecrets\s*(?:\.|\[)/i);
		assert.doesNotMatch(value, /\b(?:git\s+push|gh\s+(?:pr|issue))\b/i);
	} else if (value && typeof value === 'object') {
		assert(!Object.hasOwn(value, 'secrets'), 'No secrets in the carrier watch');
		for (const child of Object.values(value)) checkReadOnly(child);
	}
}

// Both test runners use the project's YAML parser, not the workflow's spelling.
export function checkWatchWorkflow() {
	const path = new URL('../../.github/workflows/carrier-catalog-watch.yml', import.meta.url);
	const workflow = mapping(YAML.parse(readFileSync(path, 'utf8')));
	assert.deepStrictEqual(workflow.on, { schedule: [{ cron: '17 6 1 * *' }] });
	assert.deepStrictEqual(workflow.permissions, { contents: 'read' });
	assert.equal(mapping(workflow.concurrency)['cancel-in-progress'], true);
	checkReadOnly(workflow);

	const jobs = mapping(workflow.jobs);
	assert(Object.hasOwn(jobs, 'compare'), 'Missing comparison job');
	const allowed = [{}, { contents: 'none' }, { contents: 'read' }];
	for (const [name, definition] of Object.entries(jobs)) {
		const job = mapping(definition);
		const effective: unknown = 'permissions' in job ? job.permissions : workflow.permissions;
		assert(
			allowed.some((policy) => isDeepStrictEqual(policy, effective)),
			`Permissions: ${name}`,
		);
		assert(Array.isArray(job.steps), `Missing steps: ${name}`);
		let checkout = false;
		let upload = false;
		for (const step of job.steps.map(mapping)) {
			if (typeof step.uses !== 'string') continue;
			const action = step.uses.split('@')[0]?.toLowerCase();
			if (action === 'actions/checkout') {
				assert.equal(mapping(step.with)['persist-credentials'], false);
				checkout = true;
			}
			if (action === 'actions/upload-artifact') {
				assert.equal(mapping(step.with)['retention-days'], 35);
				upload = true;
			}
		}
		if (name === 'compare') {
			assert(checkout, 'Missing checkout');
			assert(upload, 'Missing review artifact');
		}
	}
}

if (import.meta.main) checkWatchWorkflow();
