#!/usr/bin/env bun
// Bundle-delta gate for the built SPA and the federation bundles.
//
// Every budget is RELATIVE to a measured baseline. Initial-route and
// single-chunk budgets retain the pre-migration baseline captured at commit
// 2b9051b8 (plan todo 19), archived repo-locally under
// `test-results/premigration-build/`. The aggregate baselines include the
// accepted feature footprints documented below. Absolute ceilings are a SECOND
// constraint, not a replacement: a budget is the SMALLER of the two — which is
// how a re-derived baseline stays bounded rather than reissuing its full ratio.
//
// BASELINE (gzip level 9 under Bun — Bun's zlib and Node's differ by ~0.3%, so
// the baseline is Bun's, matching CI). Reproduce with:
//   bun scripts/ci/bundle-report.mjs --dist test-results/premigration-build/public
//
// Raising a number here is NOT the default response to a breach. An accepted
// feature-footprint rebaseline must preserve the displaced measurement, cite an
// open debt entry, and retain bounded headroom so subsequent growth still fails.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { assertFederationAssetSet, discoverFederationAssets } from '../federation-assets.ts';

const KIB = 1024;

const SPA_BASELINE = {
	// ACCEPTED, TRACKED REGRESSION: hotspot consent handling, measured 2026-11-22.
	// Main a5ad2281: 1,269,613/1,469,412 B total/precache; d543e160:
	// 1,271,045/1,470,838 B (+1,432/+1,426 B), over the old ceilings by
	// 1,030/1,022 B. The growth comes from consent, focus and radio-bound
	// recovery in HotspotDialog, HotspotActivationConfirm, WifiModeSelector
	// and wifi-entry-request, with no new locale keys or catalog chunks.
	// The figures use the larger of two Bun builds per tree; commit ID and
	// build timestamp can vary the gzip size. Rebaseline to the measured
	// footprint under TD-spa-i18n-catalog-size (still open), retaining
	// 1,253,631/1,453,432 B below. Both 16 KiB headrooms, ratios,
	// route/chunk/federation and Workbox limits stay fixed.
	// ACCEPTED, TRACKED REGRESSION: System Logs, measured 2026-11-18.
	// Main f6c9a2fb: 1,130,265/1,329,981 B total/precache; 0e347d01:
	// 1,253,631/1,453,432 B (+123,366/+123,451 B), over the old ceilings by
	// 1,534/1,624 B. The new systemLogs and timeline catalog chunks (ten
	// locales) carry 62,914 B, the lazy view chunks 41,161 B, the lazy list
	// virtualizer 9,535 B, the log schema 4,971 B, vendor-core 1,726 B and CSS
	// 1,393 B. Both aggregate checks count the lazy chunks in this build, and
	// the production sourcemaps show no source module in more than one emitted
	// chunk. The build embeds the short commit ID and a UTC build timestamp, so
	// repeat gzip measurements can differ. Rebaseline to the measured footprint
	// under TD-spa-i18n-catalog-size (still open), retaining
	// 1,235,713/1,435,424 B below. Both 16 KiB headrooms, ratios,
	// route/chunk/federation and Workbox limits stay fixed.
	// ACCEPTED, TRACKED REGRESSION — kernel update UI, measured 2026-10-28.
	// Main 64c69d97: 1,229,723/1,429,441 B total/precache; c000188d:
	// 1,235,713/1,435,424 B (+5,990/+5,983 B). Nineteen operator keys x
	// ten locales add 4,215 B to settings; the dialog is already lazy.
	// Rebaseline to the measured footprint under TD-spa-i18n-catalog-size
	// (still open), retaining 1,213,588/1,413,236 B below. Both 16 KiB
	// headrooms, ratios, route/chunk/federation and Workbox limits stay fixed.
	// ACCEPTED, TRACKED REGRESSION — artwork-only rebaseline on 2026-10-20.
	// v2026.10.0 replaces 4,192 B of precached artwork with 62,942 B:
	// exactly +58,750 B, not the build's full precache delta. Preserve the
	// displaced 1,354,486 B measurement below and the 16 KiB absolute headroom.
	// TD-brand-assets-precache-size stays open. Total SPA, route, chunk,
	// federation and Workbox per-file ceilings are unchanged.
	// ACCEPTED, TRACKED REGRESSION — re-derived 2026-10-13 for the integrated
	// update-system operator surface. Ten-locale refusal/recovery copy retains
	// Paraglide's per-message x 10-locale expansion (TD-spa-i18n-catalog-size,
	// open), alongside the current-link Updates/Live evidence controls.
	// Measured lane deltas (total/precache): I18N +0.4/+0.3 KiB (rounded);
	// FRONT2 first breaches the old budgets by 2,561/2,563 B; C2 adds
	// 2,997/2,999 B, C3 120/118 B, FRONT3 369/372 B, A3 1,398/1,400 B,
	// remaining picks 977/975 B, integration -41/-44 B. A6/P4 change no SPA
	// source; F4's additive refusal key and Stop controls add 367/371 B.
	// Final measurements: 1,213,588/1,354,486 B, over the previous budgets
	// by exactly 8,748/8,754 B. The displaced 1,188,456/1,329,348 B baselines
	// remain below: +25,132/+25,138 B accepted footprint, not resolved debt.
	// Both 16 KiB absolute headrooms, initial-route, single-chunk and federation
	// ceilings are unchanged; further growth remains bounded.
	// ACCEPTED, TRACKED REGRESSION — re-derived 2026-09-25 for the Todo 41
	// Updates dialog rebuild, app-wide orchestrator badge and Go Live refusal
	// band. The dialog remains a lazy chunk (10.5 KiB gzip, off the initial route);
	// ten-locale operator copy and the new surfaces increased total SPA gzip by
	// 42,142 B (+3.7%) and precache gzip by 42,167 B (+3.3%) over the displaced
	// 1,146,314 B / 1,287,181 B baselines. TD-spa-i18n-catalog-size stays open;
	// both displaced measurements are retained below. The 16 KiB absolute
	// headroom, initial-route and single-chunk ceilings are unchanged.
	// ACCEPTED, TRACKED REGRESSION — re-derived 2026-09-23 for the
	// capture-failover-resilience operator surface (6 notice + 21 UI keys across
	// all 10 locales). Fresh origin/main still passed; this branch exceeded the
	// existing aggregate and precache budgets by 8,925 B and 11,139 B. See
	// TD-spa-i18n-catalog-size for the measured deltas and reduction path.
	// The 2026-09-04 measurements remain in SPA_DISPLACED_BASELINES; the 16 KiB
	// absolute headroom, initial-route and single-chunk ceilings are unchanged.
	// ACCEPTED, TRACKED REGRESSION — re-derived 2026-09-04 on the media-island
	// branch, and the SAME root cause as the 2026-09-01 step it displaces. The
	// PiP/PbP composition surface adds twenty operator-facing message keys x 10
	// locales, measured at 6,688 B aggregate and 6,759 B precache — 96% of it
	// Paraglide's per-message x 10-locale expansion, not code. The tree was
	// already at 99.5% of the aggregate ceiling and 99.8% of the precache one, so
	// any feature carrying operator copy breached them; trimming this surface's
	// prose first recovered 941 B and could not close the gap.
	//
	// Authorised by TD-spa-i18n-catalog-size (open). Every displaced measurement
	// is preserved below and reported on every run; the initial-route and
	// single-chunk ceilings are NOT widened. Both aggregates now carry a SECOND,
	// absolute ceiling so a re-derivation cannot hand back a fresh 12% to spend
	// silently — precache gained one here for the reason totalGzip already had.
	totalGzip: 1_271_045,
	initialRouteGzip: 497_196,
	largestChunkGzip: 461_577,
	precacheGzip: 1_470_838,
};

// The aggregate's binding constraint. A ratio applied to a freshly re-derived
// baseline would release ~118 KiB of unearned headroom — 27x the growth that
// forced the re-derivation — so the total is capped absolutely instead. Sized
// from the measured ~500 B gzip that one operator-facing message key costs
// across 10 locales: roughly 32 further keys, comfortably clear of the 43 B of
// build nondeterminism observed between this measurement and CI's own, and far
// too small to absorb another feature-scale surface. #662 adds an approved
// 2 KiB to both absolute ceilings (TD-spa-i18n-catalog-size); #784 adds 2 more
// and #806 one. #928 (picture shape and camera orientation, 33 texts in ten
// locales) adds an approved 7 KiB here and 6 KiB to the precache.
const SPA_TOTAL_ABSOLUTE_HEADROOM = 28 * KIB;

// The precache aggregate's binding constraint, added 2026-09-04 for exactly the
// reason the total has one: re-deriving it under the 1.12 ratio alone would
// release ~135 KiB of unearned headroom, 20x the growth that forced the
// re-derivation. Raised together with the total.
const SPA_PRECACHE_ABSOLUTE_HEADROOM = 27 * KIB;

// The baselines a tracked, accepted regression displaced, newest last. Kept so a
// budget above can never read as "the size it has always been", and re-stated on
// every run so each accepted step stays visible instead of living in a comment.
const SPA_DISPLACED_BASELINES = {
	totalGzip: [
		{ bytes: 762_410, label: 'pre-Phase-C', debt: 'TD-modem-phase-c-spa-size' },
		{ bytes: 982_392, label: 'Phase-C', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_103_680, label: 'pre-composition', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_121_005, label: 'pre-capture-failover', debt: 'TD-spa-i18n-catalog-size' },
		{ bytes: 1_146_314, label: 'pre-update-orchestrator', debt: 'TD-spa-i18n-catalog-size' },
		{
			bytes: 1_188_456,
			label: 'pre-integrated-update-system',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_213_588,
			label: 'pre-kernel-update-ui',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_235_713,
			label: 'pre-system-logs',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_253_631,
			label: 'pre-hotspot-consent',
			debt: 'TD-spa-i18n-catalog-size',
		},
	],
	precacheGzip: [
		{ bytes: 903_286, label: 'pre-Phase-C', debt: 'TD-modem-phase-c-spa-size' },
		{
			bytes: 1_123_271,
			label: 'pre-composition / pre-experience-stability',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_261_883,
			label: 'parallel media-island measurement',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_259_658,
			label: 'pre-capture-failover',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_287_181,
			label: 'pre-update-orchestrator',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_329_348,
			label: 'pre-integrated-update-system',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_354_486,
			label: 'pre-brand-assets-v2026.10.0',
			debt: 'TD-brand-assets-precache-size',
		},
		{
			bytes: 1_413_236,
			label: 'pre-kernel-update-ui',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_435_424,
			label: 'pre-system-logs',
			debt: 'TD-spa-i18n-catalog-size',
		},
		{
			bytes: 1_453_432,
			label: 'pre-hotspot-consent',
			debt: 'TD-spa-i18n-catalog-size',
		},
	],
};

// Per-file, keyed on the emitted federation filename. Entry names are stable;
// shared chunks are hashed, so they are matched on the pre-hash stem. Captured by
// building `bun run build:federation` in a worktree at the baseline commit.
//
// `toast-host.js` carries the static catalog for all three dialogs. Federation
// uses isolated locale-modules plus full output minification. No catalog bytes
// are moved into extra chunks to evade a per-file cap.
const FEDERATION_BASELINE = {
	// Re-measured 2026-11-09 on 85d2b20a after sharing tailwind-merge through
	// the v4 lite entry. Default v4 measures 694,717/7,753 B, already exceeding
	// the historical 674,809/7,709 B ceilings. Lite measures 680,351/7,753 B;
	// the static catalog debt includes the update-check and Spanish corrections.
	// Preserve displaced measurements below and bound headroom to 8 KiB/128 B,
	// rather than silently releasing a fresh 10%. See the November baseline doc.
	'toast-host.js': 680_351,
	'server.js': 26_645,
	'frontend.css': 24_087,
	'encoder.js': 22_713,
	'audio.js': 7_753,
	'InfoPopover.js': 6_104,
	// ComingSoon, shared by Audio and Server, rode inside the InfoPopover chunk
	// above until the encoder dialog's picture shape help also used InfoPopover;
	// Rollup then folded InfoPopover into toast-host.js, under that file's own
	// ceiling, and left ComingSoon as its own chunk. Measured 2026-12-21 at 924 B;
	// InfoPopover keeps its 6,104 B ceiling should it split out again.
	'ComingSoon.js': 924,
	'input.js': 3_845,
	// Shared by Audio and Encoder since before main 0e16840e; not a catalog split.
	// Measured with the compact federation output (all other ceilings unchanged).
	'sources-view-model.js': 603,
};

const FEDERATION_ABSOLUTE_HEADROOM = {
	'toast-host.js': 8 * KIB,
	'audio.js': 128,
};

// The baselines a tracked, approved debt retired. Kept so the budget above can
// never read as "the size it has always been", and reported on every run so the
// accepted regression stays visible instead of living only in a comment.
const FEDERATION_PREMIGRATION_BASELINE = {
	'toast-host.js': {
		bytes: 223_579,
		label: 'pre-migration',
		debt: 'TD-federation-i18n-catalog-size',
	},
};

// e3f17c2a's measurements and their 10% ceilings were exceeded before this
// dependency refresh. Keep both visible after enabling the publication gate.
const FEDERATION_DISPLACED_BASELINES = {
	'toast-host.js': {
		bytes: 613_463,
		label: '2026-08-15',
		debt: 'TD-federation-i18n-catalog-size',
	},
	'audio.js': {
		bytes: 7_009,
		label: '2026-08-15',
		debt: 'TD-federation-i18n-catalog-size',
	},
};

const budget = (baseline, ratio, absolute) =>
	Math.floor(
		absolute === undefined ? baseline * ratio : Math.min(baseline * ratio, baseline + absolute),
	);

const kib = (bytes) => `${(bytes / KIB).toFixed(1)} KiB`;

const gzipBytes = (dir, relativePath) =>
	gzipSync(readFileSync(join(dir, relativePath)), { level: 9 }).length;

/** Every url in the service worker's injected `precacheAndRoute([...])` manifest. */
function precacheUrls(dist) {
	const sw = readFileSync(join(dist, 'sw.js'), 'utf8');
	const callIndex = sw.indexOf('precacheAndRoute(');
	const arrayStart = sw.indexOf('[', callIndex);
	if (callIndex === -1 || arrayStart === -1) {
		throw new Error('sw.js carries no precacheAndRoute(...) manifest');
	}
	let depth = 0;
	let arrayEnd = -1;
	for (let i = arrayStart; i < sw.length; i += 1) {
		if (sw[i] === '[') depth += 1;
		else if (sw[i] === ']' && --depth === 0) {
			arrayEnd = i;
			break;
		}
	}
	if (arrayEnd === -1) throw new Error('sw.js precache manifest array is unterminated');
	return [
		...sw.slice(arrayStart, arrayEnd + 1).matchAll(/["']?url["']?\s*:\s*["']([^"']+)["']/g),
	].map((match) => match[1].replace(/^\.?\//, ''));
}

function measureSpa(dist) {
	const html = readFileSync(join(dist, 'index.html'), 'utf8');
	const initialSet = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map(
		([, ref]) => ref,
	);
	if (initialSet.length === 0) {
		throw new Error(
			`no JS references in ${dist}/index.html — run \`bun run build:frontend\` first`,
		);
	}
	const rows = readdirSync(join(dist, 'assets'))
		.filter((name) => name.endsWith('.js') || name.endsWith('.css'))
		.map((name) => ({
			ref: `assets/${name}`,
			gzip: gzipBytes(dist, `assets/${name}`),
			initial: initialSet.includes(`assets/${name}`),
		}))
		.sort((left, right) => right.gzip - left.gzip);

	return {
		rows,
		totalGzip: rows.reduce((total, row) => total + row.gzip, 0),
		initialRouteGzip: initialSet.reduce((total, ref) => total + gzipBytes(dist, ref), 0),
		largestChunkGzip: rows[0].gzip,
		precacheGzip: precacheUrls(dist)
			.filter((url) => existsSync(join(dist, url)))
			.reduce((total, url) => total + gzipBytes(dist, url), 0),
	};
}

// Rolldown's default hash has eight base64url characters, including "-" and "_".
// Fixing the length preserves hyphenated names while accepting hyphens in hashes.
export function federationStem(filename) {
	return filename.replace(/-[A-Za-z0-9_-]{8}(?=\.[a-z]+$)/, '');
}

function measureFederation(dir) {
	return readdirSync(dir)
		.filter((name) => name.endsWith('.js') || name.endsWith('.css'))
		.map((name) => ({ name, stem: federationStem(name), gzip: gzipBytes(dir, name) }))
		.sort((left, right) => right.gzip - left.gzip);
}

const failures = [];

function check(label, actual, allowed, baseline) {
	const delta =
		baseline === undefined
			? ''
			: ` (baseline ${kib(baseline)}, ${((actual / baseline - 1) * 100).toFixed(1)}%)`;
	const verdict = actual > allowed ? 'FAIL' : 'ok';
	process.stdout.write(
		`${verdict.padEnd(5)} ${label.padEnd(34)} ${kib(actual).padStart(11)} of ${kib(allowed).padStart(11)}${delta}\n`,
	);
	if (process.argv.includes('--exact'))
		process.stdout.write(`bytes ${label}: ${actual} / ${allowed}\n`);
	if (actual > allowed) {
		failures.push(`${label}: ${actual} B exceeds the ${allowed} B budget by ${actual - allowed} B`);
	}
}

const distArg = process.argv.indexOf('--dist');
const DIST = distArg === -1 ? 'dist/public' : process.argv[distArg + 1];
const federationOnly = process.argv.includes('--federation-only');
if (!federationOnly) {
	const spa = measureSpa(DIST);

	const report = ['chunk                                          gzip      initial-route'];
	for (const row of spa.rows) {
		report.push(`${row.ref.padEnd(46)} ${kib(row.gzip).padStart(10)}  ${row.initial ? 'yes' : ''}`);
	}
	process.stdout.write(`${report.join('\n')}\n\n`);

	check(
		'total SPA JS+CSS gzip',
		spa.totalGzip,
		budget(SPA_BASELINE.totalGzip, 1.12, SPA_TOTAL_ABSOLUTE_HEADROOM),
		SPA_BASELINE.totalGzip,
	);
	check(
		'service-worker precache gzip',
		spa.precacheGzip,
		budget(SPA_BASELINE.precacheGzip, 1.12, SPA_PRECACHE_ABSOLUTE_HEADROOM),
		SPA_BASELINE.precacheGzip,
	);
	check(
		'largest single chunk gzip',
		spa.largestChunkGzip,
		budget(SPA_BASELINE.largestChunkGzip, 1.15),
		SPA_BASELINE.largestChunkGzip,
	);
	check(
		'initial-route JS gzip',
		spa.initialRouteGzip,
		budget(SPA_BASELINE.initialRouteGzip, 1.1, 200 * KIB),
		SPA_BASELINE.initialRouteGzip,
	);

	for (const [metric, displaced] of Object.entries(SPA_DISPLACED_BASELINES)) {
		const actual = spa[metric];
		for (const retired of displaced) {
			const growth = ((actual / retired.bytes - 1) * 100).toFixed(1);
			process.stdout.write(
				`      ^ tracked debt ${retired.debt} (docs/TECHNICAL_DEBT.md): ` +
					`${retired.label} ${metric} baseline ${kib(retired.bytes)}, now +${growth}%\n`,
			);
		}
	}
}

// Federation is built by a SEPARATE command, so its absence is not a failure —
// except in the publish job's --federation-only gate, which requires the graph.
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const federationDir = join('dist', 'federation', version);
if (existsSync(federationDir)) {
	if (federationOnly) {
		assertFederationAssetSet(discoverFederationAssets(federationDir));
	}
	process.stdout.write(`\nfederation ${federationDir}\n`);
	for (const asset of measureFederation(federationDir)) {
		const baseline = FEDERATION_BASELINE[asset.stem];
		if (baseline === undefined) {
			failures.push(`federation ${asset.name}: no baseline for stem ${asset.stem}`);
			process.stdout.write(
				`FAIL  ${asset.name.padEnd(34)} ${kib(asset.gzip).padStart(11)} — unbaselined asset\n`,
			);
			continue;
		}
		check(
			`federation ${asset.stem}`,
			asset.gzip,
			budget(baseline, 1.1, FEDERATION_ABSOLUTE_HEADROOM[asset.stem] ?? 150 * KIB),
			baseline,
		);

		for (const retired of [
			FEDERATION_PREMIGRATION_BASELINE[asset.stem],
			FEDERATION_DISPLACED_BASELINES[asset.stem],
		].filter(Boolean)) {
			const growth = ((asset.gzip / retired.bytes - 1) * 100).toFixed(1);
			process.stdout.write(
				`      ^ tracked debt ${retired.debt} (docs/TECHNICAL_DEBT.md): ` +
					`${retired.label} baseline ${kib(retired.bytes)}, now +${growth}%\n`,
			);
		}
	}
} else {
	if (federationOnly) failures.push(`federation output missing: ${federationDir}`);
	else process.stdout.write(`\nfederation: ${federationDir} absent — skipped\n`);
}

if (failures.length > 0) {
	for (const failure of failures) console.error(`::error::${failure}`);
	process.exit(1);
}
