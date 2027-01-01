import { expect, test } from 'bun:test';
import { capabilitiesMessageSchema, LIVE_PROGRAM_OUTPUT_FEATURE } from '@ceraui/rpc/schemas';

test('the public RPC token matches live program output only when advertised', () => {
	const base = {
		platform: { supports_h265: true, hardware_accelerated: true, max_resolution: '2160p' },
		encoder: { codecs: ['h264'], bitrate_range: { min: 500, max: 50000, unit: 'kbps' } },
		sources: [],
	};
	const caps = capabilitiesMessageSchema.parse({ ...base, features: ['live-program-output'] });
	expect(caps.features).toContain(LIVE_PROGRAM_OUTPUT_FEATURE);
	expect(capabilitiesMessageSchema.parse(base).features).toBeUndefined();
});
