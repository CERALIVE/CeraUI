import type { Pipeline } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";

import type { EncoderConfig } from "$main/dialogs/EncoderDialog.svelte";

import { buildEncoderSetConfig, getOverrideGate } from "./encoderConfig";

// Minimal Pipeline fixtures — only the override-capability flags matter here.
function makePipeline(
	supportsResolutionOverride: boolean,
	supportsFramerateOverride: boolean,
): Pipeline {
	return {
		name: "Test Pipeline",
		description: "fixture",
		supportsAudio: true,
		supportsResolutionOverride,
		supportsFramerateOverride,
	};
}

const bothOverrides = makePipeline(true, true);
const noOverrides = makePipeline(false, false);
const resolutionOnly = makePipeline(true, false);
const framerateOnly = makePipeline(false, true);

// A fully-populated draft, as EncoderDialog writes it back to LiveView.
function makeDraft(overrides: Partial<EncoderConfig> = {}): EncoderConfig {
	return {
		source: "hdmi",
		resolution: "1080p",
		framerate: 30,
		bitrate: 7000,
		bitrateOverlay: true,
		...overrides,
	};
}

describe("buildEncoderSetConfig", () => {
	describe("base field mapping (draft → setConfig)", () => {
		it("maps source → pipeline", () => {
			const out = buildEncoderSetConfig(makeDraft(), bothOverrides);
			expect(out.pipeline).toBe("hdmi");
		});

		it("maps bitrateOverlay → bitrate_overlay", () => {
			const out = buildEncoderSetConfig(makeDraft(), bothOverrides);
			expect(out.bitrate_overlay).toBe(true);
		});

		it("maps bitrate → max_br", () => {
			const out = buildEncoderSetConfig(makeDraft(), bothOverrides);
			expect(out.max_br).toBe(7000);
		});

		it("forwards bitrate_overlay=false explicitly (not dropped as falsy)", () => {
			const out = buildEncoderSetConfig(
				makeDraft({ bitrateOverlay: false }),
				bothOverrides,
			);
			expect(out.bitrate_overlay).toBe(false);
			expect("bitrate_overlay" in out).toBe(true);
		});

		it("omits undefined base fields", () => {
			const out = buildEncoderSetConfig(
				{
					source: undefined,
					resolution: undefined,
					framerate: undefined,
					bitrate: undefined,
					bitrateOverlay: undefined,
				},
				bothOverrides,
			);
			expect(out).toEqual({});
		});
	});

	describe("resolution capability gating", () => {
		it("includes resolution when supportsResolutionOverride === true", () => {
			const out = buildEncoderSetConfig(makeDraft(), resolutionOnly);
			expect(out.resolution).toBe("1080p");
		});

		it("excludes resolution when supportsResolutionOverride === false", () => {
			const out = buildEncoderSetConfig(makeDraft(), framerateOnly);
			expect(out.resolution).toBeUndefined();
			expect("resolution" in out).toBe(false);
		});

		it("excludes resolution when no pipeline metadata is available", () => {
			const out = buildEncoderSetConfig(makeDraft(), undefined);
			expect("resolution" in out).toBe(false);
		});

		it("excludes resolution when supported but draft value is undefined", () => {
			const out = buildEncoderSetConfig(
				makeDraft({ resolution: undefined }),
				bothOverrides,
			);
			expect("resolution" in out).toBe(false);
		});
	});

	describe("framerate capability gating", () => {
		it("includes framerate when supportsFramerateOverride === true", () => {
			const out = buildEncoderSetConfig(makeDraft(), framerateOnly);
			expect(out.framerate).toBe(30);
		});

		it("excludes framerate when supportsFramerateOverride === false", () => {
			const out = buildEncoderSetConfig(makeDraft(), resolutionOnly);
			expect(out.framerate).toBeUndefined();
			expect("framerate" in out).toBe(false);
		});

		it("excludes framerate when no pipeline metadata is available", () => {
			const out = buildEncoderSetConfig(makeDraft(), undefined);
			expect("framerate" in out).toBe(false);
		});

		it("excludes framerate when supported but draft value is undefined", () => {
			const out = buildEncoderSetConfig(
				makeDraft({ framerate: undefined }),
				bothOverrides,
			);
			expect("framerate" in out).toBe(false);
		});
	});

	describe("video codec (Auto omits, explicit forwards)", () => {
		it("omits video_codec when codec is undefined (Auto)", () => {
			const out = buildEncoderSetConfig(
				makeDraft({ codec: undefined }),
				bothOverrides,
			);
			expect("video_codec" in out).toBe(false);
		});

		it("omits video_codec when codec is absent from the draft entirely", () => {
			const out = buildEncoderSetConfig(makeDraft(), bothOverrides);
			expect("video_codec" in out).toBe(false);
		});

		it("forwards video_codec = h264 when explicitly chosen", () => {
			const out = buildEncoderSetConfig(
				makeDraft({ codec: "h264" }),
				bothOverrides,
			);
			expect(out.video_codec).toBe("h264");
		});

		it("forwards video_codec = h265 when explicitly chosen", () => {
			const out = buildEncoderSetConfig(
				makeDraft({ codec: "h265" }),
				bothOverrides,
			);
			expect(out.video_codec).toBe("h265");
		});

		it("forwards codec independently of pipeline override gating", () => {
			// codec is platform-derived, NOT pipeline-gated — a no-override pipeline
			// still forwards an explicit codec.
			const out = buildEncoderSetConfig(
				makeDraft({ codec: "h265" }),
				noOverrides,
			);
			expect(out.video_codec).toBe("h265");
			expect("resolution" in out).toBe(false);
			expect("framerate" in out).toBe(false);
		});

		it("forwards video_codec = null when the operator returned to Automatic", () => {
			const out = buildEncoderSetConfig(
				makeDraft({ codec: null }),
				bothOverrides,
			);
			expect(out).toHaveProperty("video_codec", null);
		});
	});

	describe("balancer and passthrough (format keys the dialog writes on change only)", () => {
		it("forwards the balancer the draft carries", () => {
			expect(
				buildEncoderSetConfig(makeDraft({ balancer: "fixed" }), bothOverrides)
					.balancer,
			).toBe("fixed");
			expect(
				buildEncoderSetConfig(
					makeDraft({ balancer: "adaptive" }),
					bothOverrides,
				).balancer,
			).toBe("adaptive");
		});

		it("omits balancer when the draft has none", () => {
			expect(
				"balancer" in buildEncoderSetConfig(makeDraft(), bothOverrides),
			).toBe(false);
		});

		it("writes video_passthrough only when the draft carries it (the camera-stream switch was flipped)", () => {
			for (const passthrough of ["auto", "force", "off", "on"] as const) {
				const out = buildEncoderSetConfig(
					makeDraft({ passthrough }),
					bothOverrides,
				);
				expect(out.video_passthrough).toBe(passthrough);
			}
			expect(
				"video_passthrough" in
					buildEncoderSetConfig(makeDraft(), bothOverrides),
			).toBe(false);
		});
	});

	describe("end-to-end shape", () => {
		it("a fully-supported pipeline forwards all five fields", () => {
			const out = buildEncoderSetConfig(makeDraft(), bothOverrides);
			expect(out).toEqual({
				pipeline: "hdmi",
				bitrate_overlay: true,
				max_br: 7000,
				resolution: "1080p",
				framerate: 30,
			});
		});

		it("a no-override pipeline forwards only pipeline/overlay/bitrate", () => {
			const out = buildEncoderSetConfig(makeDraft(), noOverrides);
			expect(out).toEqual({
				pipeline: "hdmi",
				bitrate_overlay: true,
				max_br: 7000,
			});
		});
	});
});

describe("getOverrideGate — capability gating (Task 28)", () => {
	it("allows both overrides when the pipeline supports both", () => {
		expect(getOverrideGate(bothOverrides)).toEqual({
			resolution: true,
			framerate: true,
		});
	});

	it("blocks both overrides when the pipeline supports neither", () => {
		expect(getOverrideGate(noOverrides)).toEqual({
			resolution: false,
			framerate: false,
		});
	});

	it("blocks framerate while allowing resolution", () => {
		expect(getOverrideGate(resolutionOnly)).toEqual({
			resolution: true,
			framerate: false,
		});
	});

	it("blocks resolution while allowing framerate", () => {
		expect(getOverrideGate(framerateOnly)).toEqual({
			resolution: false,
			framerate: true,
		});
	});

	it("blocks both overrides when no pipeline metadata is available", () => {
		expect(getOverrideGate(undefined)).toEqual({
			resolution: false,
			framerate: false,
		});
	});

	it("agrees with buildEncoderSetConfig: a blocked field is dropped from the payload", () => {
		const gate = getOverrideGate(noOverrides);
		const out = buildEncoderSetConfig(makeDraft(), noOverrides);
		expect(gate.resolution).toBe(false);
		expect(gate.framerate).toBe(false);
		expect("resolution" in out).toBe(false);
		expect("framerate" in out).toBe(false);
	});
});

describe("apply-now directive (wave-3 todo 12)", () => {
	it("omits apply_now by default — an ordinary save never restarts the stream", () => {
		const input = buildEncoderSetConfig(
			{
				resolution: "1080p",
				framerate: 30,
				bitrate: 5000,
				bitrateOverlay: false,
			},
			bothOverrides,
		);
		expect(input.apply_now).toBeUndefined();
	});

	it("omits apply_now when the operator explicitly chose next-start", () => {
		const input = buildEncoderSetConfig(
			{
				resolution: "1080p",
				framerate: 30,
				bitrate: 5000,
				bitrateOverlay: false,
				applyNow: false,
			},
			bothOverrides,
		);
		expect(input.apply_now).toBeUndefined();
	});

	it("forwards apply_now ONLY on the explicit apply-now choice", () => {
		const input = buildEncoderSetConfig(
			{
				resolution: "2160p",
				framerate: 30,
				bitrate: 5000,
				bitrateOverlay: false,
				applyNow: true,
			},
			bothOverrides,
		);
		expect(input.apply_now).toBe(true);
	});
});

describe("picture shape", () => {
	it("forwards a changed shape for every source, network inputs included", () => {
		for (const gate of [bothOverrides, noOverrides]) {
			const input = buildEncoderSetConfig(
				makeDraft({ pictureShape: "vertical" }),
				gate,
			);
			expect(input.picture_shape).toBe("vertical");
		}
	});

	it("omits the shape when the operator did not change it", () => {
		expect(
			"picture_shape" in buildEncoderSetConfig(makeDraft(), bothOverrides),
		).toBe(false);
	});
});

describe("failover rate policy (capture-failover-resilience todo 21)", () => {
	it("forwards the operator's policy verbatim", () => {
		for (const policy of ["retime", "adapt"] as const) {
			const input = buildEncoderSetConfig(
				makeDraft({ failoverRatePolicy: policy }),
				bothOverrides,
			);
			expect(input.failover_rate_policy).toBe(policy);
		}
	});

	it("omits the field when the dialog never offered the choice", () => {
		const input = buildEncoderSetConfig(makeDraft(), bothOverrides);
		expect("failover_rate_policy" in input).toBe(false);
	});

	it("is not pipeline-gated — a coarse pipeline still carries the policy", () => {
		const input = buildEncoderSetConfig(
			makeDraft({ failoverRatePolicy: "adapt" }),
			noOverrides,
		);
		expect(input.failover_rate_policy).toBe("adapt");
	});
});
