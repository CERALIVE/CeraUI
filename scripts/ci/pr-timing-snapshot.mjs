import { createHash } from 'node:crypto';
import workflow from './pr-timing-workflow.json' with { type: 'json' };

const repo = 'CERALIVE/CeraUI';
const created = '2026-12-14';
const first = 49185183442;
const last = 49406268978;
export const windowQuery = {
	repo,
	workflow: 'build-check.yml',
	event: 'pull_request',
	created,
	first,
	last,
};

export function digest(runs) {
	return createHash('sha256').update(JSON.stringify(runs)).digest('hex');
}

// The baseline must remain replayable after the live workflow changes.
if (digest(workflow) !== 'c565c052728eafc7a85737dc53d0cd96178561aa0efd9f9ed937917f7231cadd') {
	throw new Error('Frozen Build Check measurement inventory changed');
}
export const measurements = new Map(
	workflow.groups.flatMap(({ jobs, steps }) => jobs.map((name) => [name, steps])),
);

export function verifySnapshot({ manifest, runs }) {
	if (!manifest) throw new Error('Missing snapshot manifest');
	const { query, total_count, enumerated_ids, run_ids, sha256 } = manifest;
	if (Object.entries(windowQuery).some(([key, value]) => query?.[key] !== value))
		throw new Error('Invalid query window');
	if (
		!Array.isArray(enumerated_ids) ||
		total_count !== enumerated_ids.length ||
		new Set(enumerated_ids).size !== enumerated_ids.length ||
		!enumerated_ids.every(Number.isSafeInteger)
	) {
		throw new Error('Incomplete GitHub enumeration');
	}
	const expected = enumerated_ids.filter((id) => id >= first && id <= last);
	if (
		!expected.includes(first) ||
		!expected.includes(last) ||
		JSON.stringify(expected) !== JSON.stringify(run_ids)
	) {
		throw new Error('Invalid window membership');
	}
	if (!Array.isArray(runs)) throw new Error('Missing runs array');
	const seen = new Set();
	for (const { id } of runs) {
		if (seen.has(id)) throw new Error(`Duplicate run ${id}`);
		if (!expected.includes(id)) throw new Error(`Unexpected run ${id}`);
		seen.add(id);
	}
	for (const id of expected) if (!seen.has(id)) throw new Error(`Missing run ${id}`);
	if (sha256 !== digest(runs)) throw new Error('Sanitized runs digest mismatch');
}
