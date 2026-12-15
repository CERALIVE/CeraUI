import { report } from './pr-timing.mjs';
import { inventoryDigest } from './pr-timing-inventory.mjs';
import { digest, windowQuery } from './pr-timing-snapshot.mjs';

const { repo, created, first, last, workflow, event } = windowQuery;

// The two captures and the attempt ledger come from preservation, not from
// recomputing membership over the subset the operator wants to measure.
export function collectCandidate(source) {
	const snapshot = {
		mode: 'candidate',
		manifest: { version: 1, inventoryDigest, sha256: digest(source) },
		source,
	};
	report(snapshot);
	return snapshot;
}

export function listingPages(pages) {
	const rows = [];
	for (const [index, page] of pages.entries()) {
		if (
			page.page !== index + 1 ||
			page.total_count !== pages[0].total_count ||
			!page.workflow_runs.length
		)
			throw new Error('Inconsistent listing pages');
		rows.push(...page.workflow_runs);
	}
	if (!rows.length || rows.length !== pages[0].total_count)
		throw new Error('Incomplete listing pages');
	return rows;
}

function timing({ name, started_at, completed_at, conclusion }) {
	return { name, started_at, completed_at, conclusion };
}

async function collectAttempt(client, row) {
	const path = `repos/${repo}/actions/runs/${row.id}/attempts/1`;
	const { id, head_sha, created_at, event, run_attempt, conclusion } = await client.api.rest({
		path,
	});
	if (
		id !== row.id ||
		head_sha !== row.sha ||
		created_at !== row.createdAt ||
		event !== windowQuery.event ||
		run_attempt !== 1 ||
		!conclusion
	) {
		throw new Error(`Invalid first attempt for ${row.id}`);
	}
	const jobs = [];
	for (let page = 1; ; page++) {
		const result = await client.api.rest({ path: `${path}/jobs`, query: { per_page: 100, page } });
		for (const job of result.jobs) {
			if (job.run_id !== id || job.run_attempt !== 1) throw new Error(`Mixed jobs for ${id}`);
			jobs.push({
				id: job.id,
				...timing(job),
				steps: job.steps.map((step) => ({ number: step.number, ...timing(step) })),
			});
		}
		if (jobs.length === result.total_count) break;
		if (!result.jobs.length || jobs.length > result.total_count) {
			throw new Error(`Incomplete job pages for ${id}`);
		}
	}
	return {
		id,
		head_sha,
		created_at,
		event,
		run_attempt,
		conclusion,
		jobs,
		latest: { run_attempt: row.attempt, conclusion: row.conclusion },
	};
}

// Inject the read-only SDK in eval. Never load GitHub credentials in the offline CLI.
export async function collect(client) {
	const { items, truncated } = await client.run.list({
		repo,
		workflow,
		event,
		created,
		limit: 100,
	});
	const rows = items.filter(({ id }) => id >= first && id <= last);
	if (
		truncated ||
		rows.some((row) => row.status !== 'completed') ||
		![first, last].every((id) => rows.some((row) => row.id === id))
	) {
		throw new Error('Incomplete baseline window');
	}
	// The SDK list omits GitHub's total_count. Refuse a changing or partial day.
	const { total_count, workflow_runs } = await client.api.rest({
		path: `repos/${repo}/actions/workflows/${workflow}/runs`,
		query: { event, created, per_page: 100 },
	});
	const enumerated_ids = items.map((row) => row.id);
	if (
		total_count !== items.length ||
		JSON.stringify(enumerated_ids) !== JSON.stringify(workflow_runs.map((row) => row.id))
	) {
		throw new Error('GitHub enumeration changed during collection');
	}
	const runs = [];
	for (const row of rows) runs.push(await collectAttempt(client, row));
	const snapshot = {
		manifest: {
			query: windowQuery,
			total_count,
			enumerated_ids,
			run_ids: rows.map((row) => row.id),
			sha256: digest(runs),
		},
		runs,
	};
	// Never return a sealed record that cannot pass the offline measurement checks.
	report(snapshot);
	return snapshot;
}
