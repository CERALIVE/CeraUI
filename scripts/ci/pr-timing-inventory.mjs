import { digest, measurements } from './pr-timing-snapshot.mjs';
import workflow from './pr-timing-workflow.json' with { type: 'json' };

export const versions = {
	control: {
		workflowSha256: workflow.workflowSha256,
		runnerSha256: null,
		plannerSha256: null,
	},
	candidate: {
		workflowSha256: '74f6139c14e56f24b36f439f7ca3727c433f0824199c79faa3f0386f78c241b4',
		runnerSha256: 'eb79c34ae27c27330ed2986651d1b56d514a63c8f26dc01df387fd1546941b40',
		plannerSha256: '85dba6ba5097c177d9cb91c11a4673c0f900e0791300ef0d783379031f1d5f9e',
	},
};

// Reviewed delta from the frozen 23-job graph. Keep the historical map untouched.
export const packaging = 'Release/package contracts';
export const combined = 'Run accessibility then planned functional passes';
const impact = ['Setup Bun for impact data', 'Bound changed paths for E2E ordering'];
const census = 'Download independent E2E census';
const candidate = new Map();
for (const { key, jobs, steps } of workflow.groups) {
	let required = steps;
	switch (key) {
		case 'changes':
			required = [...steps, ...impact];
			break;
		case 'guardrails':
			required = [...steps, 'Setup Node.js', 'Prepare headless Chromium for lane cleanup tests'];
			break;
		case 'test-be':
			candidate.set(packaging, steps.slice(0, 8));
			required = [...steps.slice(0, 4), steps[6], ...steps.slice(8)];
			break;
		case 'setup-e2e':
			required = [
				...steps,
				'List independent E2E census and planned partitions',
				'Upload independent E2E census',
			];
			break;
		case 'test-e2e':
			required = [
				...steps.slice(0, 15),
				census,
				'List unsharded project and restore seeded backend config',
				'Check lane against independent E2E census',
				combined,
				'Stop E2E servers',
				'Upload E2E timing artifacts',
				'Upload lane receipt and blobs',
			];
			break;
		case 'merge-e2e-reports':
			required = [
				...steps.slice(0, 5),
				'Download lane receipts and blobs',
				census,
				'Replay available reports and verify complete membership',
				'Upload merged E2E report',
			];
			break;
	}
	for (const name of jobs) candidate.set(name, required);
}
export const inventories = { control: measurements, candidate };
export const inventoryDigest = digest([versions, [...measurements], [...candidate]]);
if (inventoryDigest !== '854cdddeeb8dd4c6d9a18e918fd53cf2cb44e4e4e8d8a7a2123ea997ee38150f')
	throw new Error('Candidate measurement inventory changed');

// The v1 event projection does not include the push head. The reviewed
// 2398 event identifies the #885 squash; reject a conflicting head if supplied.
export function matchesRollout(fingerprints, push) {
	if (!push || fingerprints.length !== 11) return false;
	if (push.head_sha != null && push.head_sha !== '6dbe5da148f7c996bc538ebd8a704c65a185aac7')
		return false;
	if (push.workflow_id != null && push.workflow_id !== 223848736) return false;
	return (
		digest([fingerprints, [push.id, push.number, push.event, push.created]]) ===
		'4b16a0855aa25564882dd947bc243f0b492e143a05b551f2172e10b971586f0d'
	);
}
