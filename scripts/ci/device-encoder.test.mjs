import { expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { liveEncoderMarkers } from './encoder-live-markers.mjs';

it('ships live program validation and Apply controls in the device build', () => {
	const assets = join(import.meta.dir, '../../dist/public/assets');
	// LiveView shares the native-mode helper with the lazy Encoder dialog.
	const scripts = readdirSync(assets)
		.filter((file) => file.endsWith('.js'))
		.map((file) => readFileSync(join(assets, file), 'utf8'));
	for (const marker of liveEncoderMarkers) {
		expect(
			scripts.some((code) => marker.test(code)),
			`missing ${marker}`,
		).toBe(true);
	}
});
