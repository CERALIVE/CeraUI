import { describe, expect, it } from 'bun:test';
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
import { extname, join } from 'node:path';
import { spawn } from 'bun';

import { liveEncoderMarkers } from './ci/encoder-live-markers.mjs';
import {
	assertFederationAssetSet,
	discoverFederationAssets,
	federationAssetKind,
	normalizeFederationAssetText,
	parsePackageVersion,
} from './federation-assets.ts';

// Derived, never literal. A pinned version silently tests whatever stale output
// a dirty checkout happens to hold, and fails outright on a clean one the moment
// package.json moves on — which it had (this read `2026.7.0` while the build
// emitted `2026.7.2`). This is the SAME resolution sign-federation.ts uses, so
// the two cannot disagree about which directory is being signed.
const ROOT = join(import.meta.dir, '..');
const VERSION = parsePackageVersion(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const OUTPUT = join(ROOT, 'dist', 'federation', VERSION);

describe('federation asset contract', () => {
	it('resolves the output directory from the root package version', () => {
		expect(VERSION).toMatch(/^\d{4}\.\d+\.\d+$/);
		expect(OUTPUT.endsWith(join('dist', 'federation', VERSION))).toBe(true);
		expect(
			existsSync(OUTPUT),
			`no federation output at ${OUTPUT} — run \`bun run build:federation\` first`,
		).toBe(true);
	});

	it('classifies entries, chunks, and styles', () => {
		expect(federationAssetKind('encoder.js')).toBe('entry');
		expect(federationAssetKind('select-hash.js')).toBe('chunk');
		expect(federationAssetKind('frontend.css')).toBe('style');
		expect(federationAssetKind('manifest.json')).toBeNull();
	});

	it('covers every built executable and stylesheet with dependency edges', () => {
		const assets = discoverFederationAssets(OUTPUT);
		expect(() => assertFederationAssetSet(assets)).not.toThrow();
		expect(assets.filter((asset) => asset.kind === 'entry')).toHaveLength(3);
		const emitted = readdirSync(OUTPUT)
			.filter((filename) => ['.js', '.css'].includes(extname(filename)))
			.sort((left, right) => left.localeCompare(right));
		expect(assets.map((asset) => asset.filename)).toEqual(emitted);
		for (const asset of assets) {
			for (const dependency of asset.imports) {
				expect(assets.some((candidate) => candidate.filename === dependency)).toBe(true);
			}
		}
	});

	it('keeps live program validation and Apply controls out of every hosted chunk', () => {
		const assets = discoverFederationAssets(OUTPUT);
		assertFederationAssetSet(assets);
		const leaks = [];
		for (const { filename, kind } of assets) {
			if (kind === 'style') continue;
			const code = readFileSync(join(OUTPUT, filename), 'utf8');
			for (const marker of liveEncoderMarkers) {
				if (marker.test(code)) leaks.push(`${filename}: ${marker}`);
			}
		}
		expect(leaks).toEqual([]);
	});

	it('ships the Encoder dialog utility without device Live bar, bonded link or development tab layouts', () => {
		const css = readFileSync(join(OUTPUT, 'frontend.css'), 'utf8');
		expect(css).toContain(String.raw`.bg-card\/60`);
		expect(css).not.toContain(String.raw`.pb-\(--live-bar-height\)`);
		expect(css).not.toContain(String.raw`.min-w-\[9ch\]`);
		expect(css).not.toContain(String.raw`.bg-primary\/12`);
	});

	it('ships federation styles without setting the host color scheme', () => {
		const assets = discoverFederationAssets(OUTPUT);
		assertFederationAssetSet(assets);
		for (const { filename } of assets.filter((asset) => asset.kind === 'style')) {
			const css = readFileSync(join(OUTPUT, filename), 'utf8');
			expect(css, filename).not.toMatch(/(?:^|[;{])\s*color-scheme\s*:/);
		}
	});

	it('rejects executable chunks outside the entry graph', () => {
		expect(() =>
			assertFederationAssetSet([
				{ filename: 'encoder.js', kind: 'entry', imports: [] },
				{ filename: 'audio.js', kind: 'entry', imports: [] },
				{ filename: 'server.js', kind: 'entry', imports: [] },
				{ filename: 'orphan.js', kind: 'chunk', imports: [] },
				{ filename: 'frontend.css', kind: 'style', imports: [] },
			]),
		).toThrow('unreachable federation chunk orphan.js');
	});

	it('rejects an asset set without emitted CSS', () => {
		expect(() =>
			assertFederationAssetSet([
				{ filename: 'encoder.js', kind: 'entry', imports: [] },
				{ filename: 'audio.js', kind: 'entry', imports: [] },
				{ filename: 'server.js', kind: 'entry', imports: [] },
			]),
		).toThrow('missing federation stylesheet');
	});

	it('removes generated trailing whitespace before signing', () => {
		expect(normalizeFederationAssetText('const x = 1;  \n\t\n')).toBe('const x = 1;\n\n');
	});

	it('matches federation budgets for eight-character base64url chunk hashes', async () => {
		const root = mkdtempSync(join(tmpdir(), 'ceraui-federation-budget-'));
		try {
			mkdirSync(join(root, 'dist/public/assets'), { recursive: true });
			mkdirSync(join(root, 'dist/federation', VERSION), { recursive: true });
			writeFileSync(join(root, 'package.json'), JSON.stringify({ version: VERSION }));
			writeFileSync(join(root, 'dist/public/index.html'), '<script src="/assets/app.js"></script>');
			writeFileSync(join(root, 'dist/public/assets/app.js'), 'export const ready = true;');
			writeFileSync(join(root, 'dist/public/sw.js'), 'precacheAndRoute([{url:"assets/app.js"}]);');
			for (const filename of [
				'sources-view-model-C-zIlhpe.js',
				'toast-host-duUb1s03.js',
				'InfoPopover-a_bCdE1-.js',
			]) {
				writeFileSync(
					join(root, 'dist/federation', VERSION, filename),
					'export const ready = true;',
				);
			}
			const child = spawn([process.execPath, join(ROOT, 'scripts/ci/bundle-report.mjs')], {
				cwd: root,
				env: process.env,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
			});
			const [stdout, stderr, exit] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect(exit, stderr).toBe(0);
			expect(stdout).toContain('federation sources-view-model.js');
			expect(stdout).toContain('federation toast-host.js');
			expect(stdout).toContain('federation InfoPopover.js');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
