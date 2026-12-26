/*
 * Source orientation: which camera mode a saved Landscape or Portrait opens, and
 * whether it is sent at all. Every reader (Start, restore, idle preview, the save
 * guard, the Source picker, the Encoder route line and the mock engine) asks
 * these functions, so they decide what actually runs.
 */

import { describe, expect, test } from 'bun:test';

import type { CaptureInputMode, NetworkStreamSource, StreamSource } from '../schemas';
import {
	AVAILABLE_FRAMERATES,
	type DeviceMode,
	type Resolution,
} from '../schemas/streaming.schema';
import {
	effectiveSourceOrientation,
	familyOffersOrientation,
	governingInputMode,
	modeOrientation,
	nearestOrientedOutput,
	offersBothOrientations,
	orientedOutputCaps,
	orientedOutputSupport,
	orientedTier,
	resolveOrientedCapture,
} from './picture-shape';

const H264 = 'video/x-h264';
const MJPEG = 'image/jpeg';

function modes(...entries: [number, number, number[]][]): DeviceMode[] {
	return entries.map(([width, height, framerates]) => ({ width, height, framerates }));
}

// A DJI Osmo Pocket 3 style family: 4K only in landscape and only at 30 fps,
// portrait at 1080 and 720.
const POCKET3_H264 = modes(
	[3840, 2160, [24, 25, 30]],
	[1920, 1080, [25, 30, 60]],
	[1280, 720, [30, 60]],
	[1080, 1920, [25, 30]],
	[720, 1280, [30]],
);
const LANDSCAPE_MJPEG = modes([1920, 1080, [30, 60]], [1280, 720, [30]]);

function family(inputMode: CaptureInputMode['inputMode'], mediaType: string, ladder: DeviceMode[]) {
	return {
		inputMode,
		mediaType,
		pipelineId: inputMode === 'mjpeg' ? 'usb_mjpeg' : 'libuvch264',
		modes: ladder,
	};
}

function camera(
	inputModes: CaptureInputMode[],
	selectedInputMode: CaptureInputMode['inputMode'] = inputModes[0]?.inputMode ?? 'uvc_h264',
	kind: 'uvc_h264' | 'hdmi' | 'camlink' = 'uvc_h264',
): StreamSource {
	return {
		origin: 'capture',
		id: 'pocket3',
		pipelineId: 'libuvch264',
		kind,
		displayName: 'DJI Osmo Pocket 3',
		devicePath: '/dev/video2',
		modes: inputModes.flatMap((entry) => entry.modes),
		inputModes,
		selectedInputMode,
		supportsAudio: true,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		audioKind: 'selectable',
		available: true,
	};
}

const POCKET3_FAMILIES = [
	family('uvc_h264', H264, POCKET3_H264),
	family('mjpeg', MJPEG, LANDSCAPE_MJPEG),
];
const POCKET3 = camera(POCKET3_FAMILIES);

describe('modeOrientation', () => {
	test('a square mode counts as landscape; only taller than wide is portrait', () => {
		expect(modeOrientation({ width: 1920, height: 1080 })).toBe('landscape');
		expect(modeOrientation({ width: 1080, height: 1080 })).toBe('landscape');
		expect(modeOrientation({ width: 1080, height: 1920 })).toBe('portrait');
	});

	test('a portrait mode is placed on the tier of its longer side, so 1080x1920 is 1080p', () => {
		expect(orientedTier(1080, 1920)).toBe('1080p');
		expect(orientedTier(720, 1280)).toBe('720p');
		expect(orientedTier(3840, 2160)).toBe('2160p');
	});
});

describe('which orientations a camera offers', () => {
	test('only the governing family counts, never the union of formats', () => {
		expect(offersBothOrientations(POCKET3)).toBe(true);
		expect(offersBothOrientations(POCKET3, 'mjpeg')).toBe(false);
		expect(governingInputMode(POCKET3, 'uvc_h265')).toBe('uvc_h264');
		expect(offersBothOrientations(camera(POCKET3_FAMILIES, 'mjpeg'))).toBe(false);
	});

	test('H.264 landscape-only plus MJPEG portrait-only offers no choice in either family', () => {
		const split = camera([
			family('uvc_h264', H264, modes([1920, 1080, [30]])),
			family('mjpeg', MJPEG, modes([1080, 1920, [30]])),
		]);
		expect(offersBothOrientations(split, 'uvc_h264')).toBe(false);
		expect(offersBothOrientations(split, 'mjpeg')).toBe(false);
		expect(familyOffersOrientation(modes([1080, 1920, [30]]), 'portrait')).toBe(true);
		expect(familyOffersOrientation(modes([1080, 1920, [30]]), 'landscape')).toBe(false);
	});

	test('a square plus a portrait mode in one family offers both', () => {
		const square = camera([
			family('uvc_h264', H264, modes([1080, 1080, [30]], [1080, 1920, [30]])),
		]);
		expect(offersBothOrientations(square)).toBe(true);
	});

	test('HDMI capture, a Cam Link and non-camera sources never offer it', () => {
		expect(offersBothOrientations(camera(POCKET3_FAMILIES, 'uvc_h264', 'hdmi'))).toBe(false);
		expect(offersBothOrientations(camera(POCKET3_FAMILIES, 'uvc_h264', 'camlink'))).toBe(false);
		expect(offersBothOrientations(undefined)).toBe(false);
		expect(
			offersBothOrientations({
				origin: 'network',
				id: 'rtmp',
				pipelineId: 'rtmp',
				labelKey: 'settings.sources.rtmp',
				requiresGateway: 'rtmp',
				url: 'rtmp://192.168.1.100:1935/publish/live',
				modes: [],
				supportsAudio: true,
				supportsResolutionOverride: false,
				supportsFramerateOverride: false,
				audioKind: 'embedded',
				available: true,
			} satisfies NetworkStreamSource),
		).toBe(false);
	});

	test('a camera that reports no per-format split offers nothing', () => {
		const flat = { ...camera([]), inputModes: undefined, modes: POCKET3_H264 } as StreamSource;
		expect(offersBothOrientations(flat)).toBe(false);
	});
});

describe('effectiveSourceOrientation: what a Start or an idle preview sends', () => {
	test('a capable engine sends the saved choice for a camera that offers both', () => {
		for (const saved of ['landscape', 'portrait'] as const)
			expect(effectiveSourceOrientation(saved, { takesOrientation: true, source: POCKET3 })).toBe(
				saved,
			);
	});

	test('an engine without the token, an absent choice or a one-orientation family sends nothing', () => {
		expect(
			effectiveSourceOrientation('portrait', { takesOrientation: false, source: POCKET3 }),
		).toBeUndefined();
		expect(
			effectiveSourceOrientation(undefined, { takesOrientation: true, source: POCKET3 }),
		).toBeUndefined();
		expect(
			effectiveSourceOrientation('portrait', {
				takesOrientation: true,
				source: POCKET3,
				inputMode: 'mjpeg',
			}),
		).toBeUndefined();
	});
});

describe('resolveOrientedCapture: the camera mode an orientation opens', () => {
	test('Pocket 3 Portrait at 2160p30 steps down to 1080x1920 at 30', () => {
		expect(
			resolveOrientedCapture(POCKET3_H264, 'portrait', { resolution: '2160p', framerate: 30 }),
		).toEqual({
			width: 1080,
			height: 1920,
			framerate: 30,
		});
	});

	test('a 60 fps request steps down to 30 in either orientation, never to a refused 4K60', () => {
		expect(
			resolveOrientedCapture(POCKET3_H264, 'portrait', { resolution: '2160p', framerate: 60 }),
		).toEqual({
			width: 1080,
			height: 1920,
			framerate: 30,
		});
		expect(
			resolveOrientedCapture(POCKET3_H264, 'landscape', { resolution: '2160p', framerate: 60 }),
		).toEqual({
			width: 3840,
			height: 2160,
			framerate: 30,
		});
	});

	test('1080p60-only plus 720p30 at a 1080p30 request chooses 720p30', () => {
		expect(
			resolveOrientedCapture(modes([1920, 1080, [60]], [1280, 720, [30]]), 'landscape', {
				resolution: '1080p',
				framerate: 30,
			}),
		).toEqual({ width: 1280, height: 720, framerate: 30 });
	});

	test('portrait-only 1080p30 at a 720p25 request has no mode', () => {
		expect(
			resolveOrientedCapture(modes([1080, 1920, [30]]), 'portrait', {
				resolution: '720p',
				framerate: 25,
			}),
		).toBeUndefined();
	});

	test('ranks by tier, then area, then width, then rate; a taller mode above the box is out', () => {
		const ladder = modes([1440, 1080, [30]], [1920, 1080, [30]], [1920, 1200, [30]]);
		expect(
			resolveOrientedCapture(ladder, 'landscape', { resolution: '1080p', framerate: 30 }),
		).toEqual({
			width: 1920,
			height: 1080,
			framerate: 30,
		});
		expect(
			resolveOrientedCapture(ladder, 'landscape', { resolution: '1440p', framerate: 30 }),
		).toEqual({
			width: 1920,
			height: 1200,
			framerate: 30,
		});
	});

	// The cases of cerastream's own ranking tests (capture/orientation/tests.rs), so
	// the route line and the mock engine name the mode the engine opens.
	describe('agrees with the engine', () => {
		const ENGINE_DEFAULT = '1080p';
		const ROWS = modes([1440, 1080, [25, 30, 60]], [1920, 1200, [30]]);

		test.each([
			[
				'the asked box holds both sides',
				[1920, 1080, 30],
				[2048, 858, 30],
				'1440p',
				30,
				[2048, 858, 30],
			],
			[
				'the wider mode of one tier',
				[1440, 1080, 30],
				[1620, 960, 25],
				'1080p',
				30,
				[1620, 960, 25],
			],
			[
				'nothing larger than the largest box',
				[3840, 2160, 30],
				[4096, 2160, 30],
				undefined,
				30,
				[3840, 2160, 30],
			],
		] as const)('%s', (_name, a, b, resolution, framerate, opened) => {
			const ladder = modes([a[0], a[1], [a[2]]], [b[0], b[1], [b[2]]]);
			const [width, height, rate] = opened;
			expect(resolveOrientedCapture(ladder, 'landscape', { resolution, framerate })).toEqual({
				width,
				height,
				framerate: rate,
			});
		});

		test.each([
			['neither axis asked', {}, [1440, 1080, 30]],
			['only a rate asked', { framerate: 60 }, [1440, 1080, 60]],
			['only a size asked', { resolution: '1440p' }, [1920, 1200, 30]],
		] as const)('%s', (_name, request, [width, height, framerate]) => {
			expect(
				resolveOrientedCapture(ROWS, 'landscape', {
					...request,
					defaultResolution: ENGINE_DEFAULT,
				}),
			).toEqual({ width, height, framerate });
		});

		test('with no rate asked, 30 fps wins over a higher rate, and only then the highest', () => {
			const at = (...framerates: number[]) =>
				resolveOrientedCapture(modes([1920, 1080, framerates]), 'landscape', {
					resolution: '1080p',
				})?.framerate;
			expect(at(25, 30, 60)).toBe(30);
			expect(at(25, 50, 59.94)).toBe(59.94);
		});

		test('both ceilings hold for every size and rate, in either orientation', () => {
			const ladder = modes([1280, 720, [30]], [1080, 1920, [30]]);
			for (const resolution of [undefined, '480p', '720p', '1080p', '1440p', '2160p'] as const)
				for (const framerate of [undefined, 25, 29.97, 30, 50, 59.94, 60] as const)
					for (const orientation of ['landscape', 'portrait'] as const) {
						const portrait = orientation === 'portrait';
						const refused =
							framerate === 25 ||
							framerate === 29.97 ||
							resolution === '480p' ||
							(portrait && resolution === '720p');
						expect(
							resolveOrientedCapture(ladder, orientation, {
								resolution,
								framerate,
								defaultResolution: ENGINE_DEFAULT,
							}),
						).toEqual(
							refused
								? undefined
								: {
										width: portrait ? 1080 : 1280,
										height: portrait ? 1920 : 720,
										framerate: 30,
									},
						);
					}
		});
	});

	test('an omitted axis is no ceiling: the largest mode in the orientation at its highest rate', () => {
		expect(resolveOrientedCapture(POCKET3_H264, 'portrait', {})).toEqual({
			width: 1080,
			height: 1920,
			framerate: 30,
		});
		expect(resolveOrientedCapture(POCKET3_H264, 'landscape', { framerate: 30 })).toEqual({
			width: 3840,
			height: 2160,
			framerate: 30,
		});
	});
});

// The engine turns a camera only into a mode of that orientation within the requested size
// and rate, and refuses the Start without one (`rank` in cerastream's `orientation.rs`).
describe('orientedOutputCaps: what a turned camera can be asked for', () => {
	const portrait = (...rows: [number, number, number[]][]) =>
		orientedOutputCaps('portrait', {
			source: camera([
				family('uvc_h264', H264, modes([1920, 1080, [30, 60]], [1280, 720, [25, 30]], ...rows)),
			]),
			takesOrientation: true,
			platform: { max_resolution: '2160p', supports_h265: true, hardware_accelerated: true },
			pipelines: undefined,
		});
	const rates = (output: ReturnType<typeof portrait>, resolution: Resolution) =>
		AVAILABLE_FRAMERATES.filter(
			(rate) => output && orientedOutputSupport(output, resolution, rate).framerate,
		);

	test('a size below every portrait mode is not offered, a larger one is', () => {
		const output = portrait([1080, 1920, [30]]);
		expect(output?.resolutions).toEqual(['1080p', '1440p', '2160p']);
		expect(output && orientedOutputSupport(output, '720p', 30).resolution).toBe(false);
		expect(output && orientedOutputSupport(output, '1080p', 30).resolution).toBe(true);
	});

	test('a rate below every portrait mode of that size is not either', () => {
		const output = portrait([1080, 1920, [30]], [720, 1280, [50]]);
		expect(rates(output, '1080p')).toEqual([30, 50, 59.94, 60]);
		expect(rates(output, '720p')).toEqual([50, 59.94, 60]);
	});

	test('a rate that CeraUI has no setting for counts too, as the engine opens it', () => {
		const turned = (...other_framerates: number[]) =>
			orientedOutputCaps('portrait', {
				source: camera([
					family('uvc_h264', H264, [
						{ width: 1920, height: 1080, framerates: [30] },
						{ width: 1080, height: 1920, framerates: [30], other_framerates },
					]),
				]),
				takesOrientation: true,
				platform: { max_resolution: '2160p', supports_h265: true, hardware_accelerated: true },
				pipelines: undefined,
			});
		expect(rates(turned(24), '1080p')).toEqual(AVAILABLE_FRAMERATES);
		expect(rates(turned(28), '1080p')).toEqual([29.97, 30, 50, 59.94, 60]);
		const output = turned(24, 15);
		expect(output && nearestOrientedOutput(output, '720p', 25)).toEqual({
			resolution: '1080p',
			framerate: 25,
		});
		expect(
			resolveOrientedCapture(output?.turned ?? [], 'portrait', {
				resolution: '1080p',
				framerate: 25,
			}),
		).toEqual({ width: 1080, height: 1920, framerate: 24 });
	});

	test('a rate that the list never names says nothing', () => {
		const output = portrait([1080, 1920, [30]]);
		for (const rate of [23.98, 24] as const)
			expect(output && orientedOutputSupport(output, '1080p', rate).framerate).toBe(true);
		const unknown = portrait([1080, 1920, []]);
		expect(rates(unknown, '1080p')).toEqual(AVAILABLE_FRAMERATES);
	});

	test.each([
		['720p', 30, '1080p', 30],
		['1080p', 25, '1080p', 30],
		['480p', 25, '1080p', 30],
	] as const)('%s at %s goes up to the closest one', (resolution, framerate, up, rate) => {
		const output = portrait([1080, 1920, [30]]);
		expect(output && nearestOrientedOutput(output, resolution, framerate)).toEqual({
			resolution: up,
			framerate: rate,
		});
	});
});
