import { intersectCaps } from "@ceraui/rpc";
import {
	type ActiveEncode,
	type CapabilitiesMessage,
	type CaptureStreamSource,
	ROUTE_REASONS,
} from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";

import en from "../../../../../packages/i18n/messages/en.json";
import {
	automaticCodec,
	cameraStreamOffered,
	codecLabel,
	expectedOutputCodec,
	manualCodecs,
	orientationNeedsEncode,
	type RouteInput,
	resolveRoute,
	routeCopy,
	routeReasonKey,
} from "./outputFormat";

const HW_PLATFORM = {
	supports_h265: true,
	hardware_accelerated: true,
	max_resolution: "3840x2160",
};
const SW_PLATFORM = {
	supports_h265: false,
	hardware_accelerated: false,
	max_resolution: "1920x1080",
};

function caps(
	encoder: Partial<CapabilitiesMessage["encoder"]> = {},
): CapabilitiesMessage {
	return {
		platform: HW_PLATFORM,
		encoder: {
			codecs: ["H264", "H265"],
			bitrate_range: { min: 500, max: 12000, unit: "kbps" },
			...encoder,
		},
		sources: [],
	} as CapabilitiesMessage;
}

function camera(
	kind: CaptureStreamSource["kind"],
	mediaTypes: string[],
	extra: Partial<CaptureStreamSource> = {},
): CaptureStreamSource {
	return {
		id: `${kind}-0`,
		origin: "capture",
		pipelineId: kind,
		kind,
		displayName: `${kind} camera`,
		devicePath: "/dev/video1",
		modes: mediaTypes.map((media_type) => ({
			width: 1920,
			height: 1080,
			framerates: [30],
			media_type,
		})),
		supportsAudio: false,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		audioKind: "none",
		available: true,
		...extra,
	} as CaptureStreamSource;
}

const H265_CAM = camera("uvc_h265", ["video/x-h265"]);
const H264_CAM = camera("uvc_h264", ["video/x-h264"]);
const MJPEG_CAM = camera("mjpeg", ["image/jpeg"]);
const HDMI = camera("hdmi", ["video/x-raw"]);
// A dual-format camera opened in its MJPEG family: only that family can reach
// the output, so its H.264 modes must not make it look passthrough-capable.
const DUAL_IN_MJPEG = camera("uvc_h264", ["video/x-h264", "image/jpeg"], {
	inputModes: [
		{
			inputMode: "uvc_h264",
			mediaType: "video/x-h264",
			pipelineId: "libuvch264",
			modes: [],
		},
		{
			inputMode: "mjpeg",
			mediaType: "image/jpeg",
			pipelineId: "usb_mjpeg",
			modes: [],
		},
	],
	selectedInputMode: "mjpeg",
});

function preStart(partial: Partial<RouteInput>): RouteInput {
	return {
		outputCodec: "h265",
		balancer: undefined,
		passthrough: undefined,
		source: H265_CAM,
		...partial,
	};
}

function live(
	encode: Partial<ActiveEncode>,
	partial: Partial<RouteInput> = {},
): RouteInput {
	return preStart({
		activeEncode: {
			codec: "h265",
			resolution: "1920x1080",
			framerate: 30,
			...encode,
		},
		...partial,
	});
}

describe("automaticCodec", () => {
	it("returns the codec the engine names as its default", () => {
		expect(automaticCodec(caps({ default_codec: "h265" }))).toBe("h265");
	});

	it("is undefined when the engine does not name a default", () => {
		expect(automaticCodec(caps())).toBeUndefined();
		expect(automaticCodec(undefined)).toBeUndefined();
	});
});

describe("manualCodecs", () => {
	it("offers exactly the codecs intersectCaps offers", () => {
		expect(
			manualCodecs(intersectCaps(HW_PLATFORM, undefined, "streaming")),
		).toEqual(["h264", "h265"]);
		expect(
			manualCodecs(intersectCaps(SW_PLATFORM, undefined, "streaming")),
		).toEqual(["h264"]);
	});
});

describe("codecLabel", () => {
	it("names each codec the way operators read it", () => {
		expect(codecLabel("h264")).toBe("H.264");
		expect(codecLabel("h265")).toBe("H.265");
		expect(codecLabel("av1")).toBe("AV1");
		expect(codecLabel("mjpeg")).toBe("MJPEG");
	});
});

describe("expectedOutputCodec", () => {
	it("prefers the operator's pick, then the engine's default, then the platform default", () => {
		expect(
			expectedOutputCodec("h264", caps({ default_codec: "h265" }), HW_PLATFORM),
		).toBe("h264");
		expect(
			expectedOutputCodec(
				undefined,
				caps({ default_codec: "av1" }),
				HW_PLATFORM,
			),
		).toBe("av1");
		expect(expectedOutputCodec(undefined, undefined, HW_PLATFORM)).toBe("h265");
		expect(expectedOutputCodec(undefined, undefined, SW_PLATFORM)).toBe("h264");
	});
});

describe("cameraStreamOffered", () => {
	it("is true only when the engine lists video-passthrough-on", () => {
		expect(
			cameraStreamOffered({
				...caps(),
				features: ["video-passthrough", "video-passthrough-on"],
			}),
		).toBe(true);
		expect(
			cameraStreamOffered({ ...caps(), features: ["video-passthrough"] }),
		).toBe(false);
		expect(cameraStreamOffered(caps())).toBe(false);
		expect(cameraStreamOffered(undefined)).toBe(false);
	});
});

describe("resolveRoute before start (first match wins)", () => {
	it("a saved legacy force predicts what auto does: it starts as auto", () => {
		expect(resolveRoute(preStart({ passthrough: "force" }))).toMatchObject({
			outcome: "sameFormatAdapted",
			outputCodec: "h265",
		});
		expect(
			resolveRoute(preStart({ passthrough: "force", balancer: "fixed" }))
				.outcome,
		).toBe("sameFormatFixed");
	});

	it("a saved legacy force with any other source is converted, never refused", () => {
		const route = resolveRoute(
			preStart({ passthrough: "force", source: MJPEG_CAM }),
		);
		expect(route.outcome).toBe("converted");
		expect(route.outputCodec).toBe("h265");
	});

	it("encoded: a raw source such as HDMI", () => {
		expect(resolveRoute(preStart({ source: HDMI }))).toMatchObject({
			outcome: "encoded",
			outputCodec: "h265",
		});
	});

	it("willTryUntouched: a saved on the engine honors, a fixed bitrate, and a source that offers the output codec", () => {
		expect(
			resolveRoute(
				preStart({
					balancer: "fixed",
					passthrough: "on",
					cameraStreamOffered: true,
				}),
			).outcome,
		).toBe("willTryUntouched");
	});

	it("vertical never promises the camera's stream untouched: it is re-encoded", () => {
		const route = resolveRoute(
			preStart({
				balancer: "fixed",
				passthrough: "on",
				cameraStreamOffered: true,
				pictureShape: "vertical",
			}),
		);
		expect(route.outcome).toBe("sameFormatFixed");
		expect(
			resolveRoute(
				preStart({
					balancer: "fixed",
					passthrough: "on",
					cameraStreamOffered: true,
					pictureShape: "widescreen",
				}),
			).outcome,
		).toBe("willTryUntouched");
	});

	it("sameFormatFixed: only the operator's on lets the camera set the bitrate", () => {
		for (const passthrough of [undefined, "auto", "force", "off"] as const) {
			expect(
				resolveRoute(
					preStart({
						balancer: "fixed",
						passthrough,
						cameraStreamOffered: true,
					}),
				).outcome,
				passthrough,
			).toBe("sameFormatFixed");
		}
		// An engine that does not honor on is sent auto, so it re-encodes.
		expect(
			resolveRoute(preStart({ balancer: "fixed", passthrough: "on" })).outcome,
		).toBe("sameFormatFixed");
	});

	it("a saved on still re-encodes under adaptive bitrate or from another format", () => {
		const on = { passthrough: "on", cameraStreamOffered: true } as const;
		expect(resolveRoute(preStart(on)).outcome).toBe("sameFormatAdapted");
		expect(
			resolveRoute(preStart({ ...on, balancer: "fixed", source: MJPEG_CAM }))
				.outcome,
		).toBe("converted");
	});

	it("sameFormatFixed: a saved off keeps a fixed-bitrate same-format source re-encoded", () => {
		expect(
			resolveRoute(preStart({ balancer: "fixed", passthrough: "off" })).outcome,
		).toBe("sameFormatFixed");
	});

	it("sameFormatAdapted: a source that offers the output codec under any adaptive balancer", () => {
		for (const balancer of [undefined, "adaptive", "aimd"] as const) {
			expect(resolveRoute(preStart({ balancer }))).toMatchObject({
				outcome: "sameFormatAdapted",
				inputCodec: "h265",
				outputCodec: "h265",
			});
		}
	});

	it("converted: a source in another format, naming both codecs", () => {
		expect(resolveRoute(preStart({ source: MJPEG_CAM }))).toMatchObject({
			outcome: "converted",
			inputCodec: "mjpeg",
			outputCodec: "h265",
		});
		expect(resolveRoute(preStart({ source: H264_CAM }))).toMatchObject({
			outcome: "converted",
			inputCodec: "h264",
			outputCodec: "h265",
		});
	});

	it("reads a multi-format camera in the format it is opened in", () => {
		expect(
			resolveRoute(preStart({ source: DUAL_IN_MJPEG, outputCodec: "h264" })),
		).toMatchObject({ outcome: "converted", inputCodec: "mjpeg" });
		expect(
			resolveRoute(
				preStart({
					source: DUAL_IN_MJPEG,
					outputCodec: "h264",
					passthrough: "force",
				}),
			).outcome,
		).toBe("converted");
	});
});

describe("resolveRoute while live (the engine's active encode wins)", () => {
	it("untouched: the engine reports passthrough", () => {
		expect(
			resolveRoute(
				live({
					passthrough: true,
					input_codec: "h265",
					route_reason: "passthrough",
				}),
			),
		).toMatchObject({
			outcome: "untouched",
			outputCodec: "h265",
			reason: "passthrough",
		});
	});

	it("encoded: no input codec (a raw source)", () => {
		expect(
			resolveRoute(live({ route_reason: "not-compressed" })),
		).toMatchObject({
			outcome: "encoded",
			reason: "not-compressed",
		});
	});

	it("sameFormatAdapted / sameFormatFixed: input codec equals the output codec", () => {
		expect(
			resolveRoute(
				live(
					{ input_codec: "h265", route_reason: "adaptive-active" },
					{ balancer: "aimd" },
				),
			),
		).toMatchObject({
			outcome: "sameFormatAdapted",
			reason: "adaptive-active",
		});
		expect(
			resolveRoute(
				live(
					{ codec: "h264", input_codec: "h264", route_reason: "gop-too-long" },
					{ balancer: "fixed" },
				),
			),
		).toMatchObject({ outcome: "sameFormatFixed", reason: "gop-too-long" });
	});

	it("converted: any other input codec", () => {
		expect(
			resolveRoute(live({ input_codec: "h264", route_reason: "cross-codec" })),
		).toMatchObject({
			outcome: "converted",
			inputCodec: "h264",
			outputCodec: "h265",
			reason: "cross-codec",
		});
	});

	it("ignores the saved settings once the engine has answered", () => {
		expect(
			resolveRoute(
				live(
					{ input_codec: "h264" },
					{ passthrough: "force", source: H265_CAM },
				),
			).outcome,
		).toBe("converted");
		expect(resolveRoute(live({})).reason).toBeUndefined();
	});
});

describe("routeCopy", () => {
	it("keys each outcome under live.encoder.route with operator codec labels", () => {
		expect(
			routeCopy({
				outcome: "converted",
				inputCodec: "mjpeg",
				outputCodec: "h265",
			}),
		).toEqual({
			key: "live.encoder.route.converted",
			params: { input: "MJPEG", output: "H.265" },
		});
		for (const outcome of [
			"untouched",
			"sameFormatAdapted",
			"sameFormatFixed",
			"encoded",
			"willTryUntouched",
		] as const) {
			const copy = routeCopy({ outcome, outputCodec: "h264" });
			expect(copy).toEqual({
				key: `live.encoder.route.${outcome}`,
				params: { codec: "H.264" },
			});
			expect(en).toHaveProperty([copy.key]);
		}
		expect(en).toHaveProperty(["live.encoder.route.converted"]);
	});
});

describe("routeReasonKey", () => {
	it("maps every producer route reason to its own catalog key", () => {
		for (const reason of ROUTE_REASONS) {
			const key = routeReasonKey(reason);
			expect(key).toBe(`live.encoder.route.reason.${reason}`);
			expect(en).toHaveProperty([key as string]);
		}
	});

	it("renders nothing for an absent or unknown reason, never the raw token", () => {
		expect(routeReasonKey(undefined)).toBeUndefined();
		expect(routeReasonKey("some-future-reason")).toBeUndefined();
	});
});

// A Pocket 3 style camera whose H.264 format offers both orientations.
const POCKET3_H264: CaptureStreamSource = {
	origin: "capture",
	id: "pocket3",
	pipelineId: "libuvch264",
	kind: "uvc_h264",
	displayName: "DJI Osmo Pocket 3",
	devicePath: "/dev/video2",
	modes: [],
	inputModes: [
		{
			inputMode: "uvc_h264",
			mediaType: "video/x-h264",
			pipelineId: "libuvch264",
			modes: [
				{
					width: 1920,
					height: 1080,
					framerates: [30, 60],
					media_type: "video/x-h264",
				},
				{
					width: 1080,
					height: 1920,
					framerates: [30],
					media_type: "video/x-h264",
				},
			],
		},
	],
	selectedInputMode: "uvc_h264",
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: "selectable",
	available: true,
};

describe("a camera orientation never promises an untouched stream it would re-encode", () => {
	const camera = {
		source: POCKET3_H264,
		takesOrientation: true,
		resolution: "1080p",
		framerate: 30,
		pictureShape: "widescreen",
	} as const;
	const sameCodecOn = (captureEncodes: boolean) =>
		resolveRoute(
			preStart({
				source: POCKET3_H264,
				outputCodec: "h264",
				balancer: "fixed",
				passthrough: "on",
				cameraStreamOffered: true,
				captureEncodes,
			}),
		).outcome;

	it("Portrait under widescreen is re-encoded", () => {
		const encodes = orientationNeedsEncode({ ...camera, saved: "portrait" });
		expect(encodes).toBe(true);
		expect(sameCodecOn(encodes)).toBe("sameFormatFixed");
	});

	it("Landscape whose mode is exactly the output can still go untouched", () => {
		const encodes = orientationNeedsEncode({ ...camera, saved: "landscape" });
		expect(encodes).toBe(false);
		expect(sameCodecOn(encodes)).toBe("willTryUntouched");
	});

	it("Portrait under vertical at a rate the mode lacks is re-encoded", () => {
		expect(
			orientationNeedsEncode({
				...camera,
				saved: "portrait",
				pictureShape: "vertical",
				framerate: 60,
			}),
		).toBe(true);
	});

	it("never promises an untouched stream while the camera's formats are unknown", () => {
		const unprobed = {
			...camera.source,
			modes: [],
			inputModes: undefined,
			selectedInputMode: undefined,
		};
		for (const source of [unprobed, undefined])
			expect(
				orientationNeedsEncode({ ...camera, source, saved: "landscape" }),
			).toBe(true);
	});

	it("an engine without the token, or nothing saved, keeps today's answer", () => {
		expect(
			orientationNeedsEncode({
				...camera,
				saved: "portrait",
				takesOrientation: false,
			}),
		).toBe(false);
		expect(orientationNeedsEncode({ ...camera, saved: undefined })).toBe(false);
	});
});
