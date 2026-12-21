/*
 * Source orientation: which camera mode a saved Landscape or Portrait opens, and
 * whether it is sent at all. Every reader (Start, restore, idle preview, the save
 * guard, the Source picker, the Encoder route line and the mock engine) asks
 * these functions, so they decide what actually runs.
 */

import { describe, expect, test } from 'bun:test';

import type { CaptureInputMode, StreamSource } from '../schemas';
import type { DeviceMode } from '../schemas/streaming.schema';
import {
	effectiveSourceOrientation,
	familyOffersOrientation,
	governingInputMode,
	modeOrientation,
	offersBothOrientations,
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
				modes: [],
				supportsAudio: true,
				supportsResolutionOverride: false,
				supportsFramerateOverride: false,
				audioKind: 'embedded',
				available: true,
			} as unknown as StreamSource),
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
