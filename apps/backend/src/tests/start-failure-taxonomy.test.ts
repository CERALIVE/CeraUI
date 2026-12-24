/**
 * Start-failure taxonomy mapping tests (device-quality-wave2 Todo 25).
 *
 * Table-driven proof that EVERY known start-path failure site maps to exactly
 * one taxonomy class + phase, that an unmapped/opaque error shape falls to
 * `engine_internal` + a logged warning and NEVER throws, and that the
 * attempt-id generator, retry policy, and suppression-window predicate behave
 * as designed. Design-only: nothing here is imported by a runtime path yet
 * (that is Todos 26-29).
 */

import { describe, expect, test } from "bun:test";

import {
	CerastreamConnectionError,
	CerastreamRpcError,
	CerastreamTimeoutError,
} from "@ceraui/cerastream";

import {
	classifyStartFailure,
	newAttemptId,
	nextBackoffDelayMs,
	shouldRetryStart,
	shouldSuppressTransientFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";

// A ZodError-shaped object without importing zod's class directly — the
// classifier recognizes it structurally (name === "ZodError"), mirroring the
// existing `isZodLikeError` in cerastream-backend.ts.
function zodLikeError(): Error {
	const err = new Error("Invalid config: srt_latency - too small");
	err.name = "ZodError";
	return err;
}

describe("classifyStartFailure — table over every known failure site", () => {
	const cases: Array<{
		name: string;
		phase: Parameters<typeof classifyStartFailure>[0];
		error: unknown;
		expectClass: ReturnType<typeof classifyStartFailure>["class"];
		expectRetriable: boolean;
		expectCode?: number | string;
	}> = [
		// ── params phase (zod / plain validation) ────────────────────────────
		{
			name: "oRPC/CeraUI zod parse failure → start_invalid",
			phase: "params",
			error: zodLikeError(),
			expectClass: "start_invalid",
			expectRetriable: false,
		},
		{
			name: "plain Error from validateConfig → start_invalid",
			phase: "params",
			error: new Error("Invalid audio delay"),
			expectClass: "start_invalid",
			expectRetriable: false,
		},
		// ── connect phase (ENOENT / ECONNREFUSED wrapped) ────────────────────
		{
			name: "connect ENOENT (engine socket absent) → engine_unavailable, retriable",
			phase: "connect",
			error: new CerastreamConnectionError(
				"failed to connect to cerastream control socket at /run/cerastream/control.sock",
				Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
			),
			expectClass: "engine_unavailable",
			expectRetriable: true,
		},
		{
			name: "connect ECONNREFUSED (engine down) → engine_unavailable, retriable",
			phase: "connect",
			error: new CerastreamConnectionError(
				"failed to connect",
				Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
			),
			expectClass: "engine_unavailable",
			expectRetriable: true,
		},
		{
			name: "connect timeout → start_timeout, retriable (connect phase)",
			phase: "connect",
			error: new CerastreamTimeoutError("connect", 10_000),
			expectClass: "start_timeout",
			expectRetriable: true,
		},
		// ── hello phase ──────────────────────────────────────────────────────
		{
			name: "hello protocol-major mismatch (-32000) → protocol_incompatible",
			phase: "hello",
			error: new CerastreamRpcError(
				-32000,
				"unsupported protocol version",
				"cerastream.protocol.unsupported_version",
				null,
			),
			expectClass: "protocol_incompatible",
			expectRetriable: false,
			expectCode: -32000,
		},
		{
			name: "hello result-shape ZodError → protocol_incompatible",
			phase: "hello",
			error: zodLikeError(),
			expectClass: "protocol_incompatible",
			expectRetriable: false,
		},
		{
			name: "hello connection lost → engine_unavailable, retriable",
			phase: "hello",
			error: new CerastreamConnectionError("control connection is not open"),
			expectClass: "engine_unavailable",
			expectRetriable: true,
		},
		{
			name: "hello timeout → start_timeout, NOT retriable (post-connect)",
			phase: "hello",
			error: new CerastreamTimeoutError("hello", 10_000),
			expectClass: "start_timeout",
			expectRetriable: false,
		},
		// ── subscribe phase ──────────────────────────────────────────────────
		{
			name: "subscribe timeout → start_timeout, NOT retriable (post-connect)",
			phase: "subscribe",
			error: new CerastreamTimeoutError("subscribe-events", 10_000),
			expectClass: "start_timeout",
			expectRetriable: false,
		},
		{
			name: "subscribe connection lost → engine_unavailable, NOT retriable (post-connect)",
			phase: "subscribe",
			error: new CerastreamConnectionError("control connection is not open"),
			expectClass: "engine_unavailable",
			expectRetriable: false,
		},
		// ── start-rpc phase (JSON-RPC codes) ─────────────────────────────────
		{
			name: "start-rpc -32602 params.invalid → start_invalid",
			phase: "start-rpc",
			error: new CerastreamRpcError(
				-32602,
				"invalid params",
				"cerastream.params.invalid",
				null,
			),
			expectClass: "start_invalid",
			expectRetriable: false,
			expectCode: -32602,
		},
		{
			name: "start-rpc -32602 mentioning the audio token later → start_invalid",
			phase: "start-rpc",
			error: new CerastreamRpcError(
				-32602,
				"invalid params: unsupported input 'audio-device-unavailable:'",
				"cerastream.params.invalid",
				null,
			),
			expectClass: "start_invalid",
			expectRetriable: false,
			expectCode: -32602,
		},
		{
			name: "subscribe -32602 with the audio reason → start_invalid",
			phase: "subscribe",
			error: new CerastreamRpcError(
				-32602,
				"invalid params: audio-device-unavailable: device is busy",
				"cerastream.params.invalid",
				null,
			),
			expectClass: "start_invalid",
			expectRetriable: false,
			expectCode: -32602,
		},
		{
			name: "start-rpc -32603 with the audio reason → engine_internal",
			phase: "start-rpc",
			error: new CerastreamRpcError(
				-32603,
				"invalid params: audio-device-unavailable: device is busy",
				"cerastream.internal",
				null,
			),
			expectClass: "engine_internal",
			expectRetriable: false,
			expectCode: -32603,
		},
		{
			name: "start-rpc -32002 already_streaming → engine_internal",
			phase: "start-rpc",
			error: new CerastreamRpcError(
				-32002,
				"already streaming",
				"cerastream.state.already_streaming",
				null,
			),
			expectClass: "engine_internal",
			expectRetriable: false,
			expectCode: -32002,
		},
		{
			name: "start-rpc -32003 device.not_found → start_invalid",
			phase: "start-rpc",
			error: new CerastreamRpcError(
				-32003,
				"device not found",
				"cerastream.device.not_found",
				null,
			),
			expectClass: "start_invalid",
			expectRetriable: false,
			expectCode: -32003,
		},
		{
			name: "start-rpc -32603 internal → engine_internal",
			phase: "start-rpc",
			error: new CerastreamRpcError(
				-32603,
				"internal",
				"cerastream.internal",
				null,
			),
			expectClass: "engine_internal",
			expectRetriable: false,
			expectCode: -32603,
		},
		{
			name: "start-rpc request timeout → start_timeout, NOT retriable (post-connect)",
			phase: "start-rpc",
			error: new CerastreamTimeoutError("start", 10_000),
			expectClass: "start_timeout",
			expectRetriable: false,
		},
		// ── playing-wait phase ───────────────────────────────────────────────
		{
			name: "playing-wait timeout → start_timeout, NOT retriable (post-connect)",
			phase: "playing-wait",
			error: new CerastreamTimeoutError("start", 10_000),
			expectClass: "start_timeout",
			expectRetriable: false,
		},
	];

	for (const c of cases) {
		test(c.name, () => {
			const failure = classifyStartFailure(c.phase, c.error, "att_test");
			expect(failure.phase).toBe(c.phase);
			expect(failure.class).toBe(c.expectClass);
			expect(failure.retriable).toBe(c.expectRetriable);
			expect(failure.attemptId).toBe("att_test");
			if (c.expectCode !== undefined) {
				expect(failure.code).toBe(c.expectCode);
			}
		});
	}

	test("reports an unavailable Start audio device and preserves the engine diagnostic", () => {
		const message =
			"invalid params: audio-device-unavailable: ALSA capture device 'hw:CARD=rockchiphdmiin' is busy or unavailable";
		const failure = classifyStartFailure(
			"start-rpc",
			new CerastreamRpcError(
				-32602,
				message,
				"cerastream.params.invalid",
				null,
			),
			"att_diagnostic",
		);

		expect(failure).toMatchObject({
			class: "audio_source_unavailable",
			code: -32602,
			message,
			retriable: false,
		});
		expect(failure.captureCause).toBeUndefined();
	});

	const mixRefusal = "audio device not found: hw:CARD=rockchiphdmiin";
	const mixRefusalCode = "cerastream.audio.device_not_found";

	test("reports a missing Start mix input and preserves the engine diagnostic", () => {
		const failure = classifyStartFailure(
			"start-rpc",
			new CerastreamRpcError(-32006, mixRefusal, mixRefusalCode, null),
			"att_mix",
		);

		expect(failure).toEqual({
			attemptId: "att_mix",
			phase: "start-rpc",
			class: "audio_source_unavailable",
			code: -32006,
			message: mixRefusal,
			retriable: false,
		});
	});

	const otherMixErrors = [
		["outside Start", "subscribe", -32006, mixRefusal, mixRefusalCode],
		[
			"with the wrong numeric code",
			"start-rpc",
			-32603,
			mixRefusal,
			mixRefusalCode,
		],
		[
			"with the wrong data code",
			"start-rpc",
			-32006,
			mixRefusal,
			"cerastream.internal",
		],
		[
			"with a different message",
			"start-rpc",
			-32006,
			`engine failure: ${mixRefusal}`,
			mixRefusalCode,
		],
	] as const;

	for (const [name, phase, code, message, dataCode] of otherMixErrors) {
		test(`an audio mix lookalike ${name} remains engine_internal`, () => {
			const failure = classifyStartFailure(
				phase,
				new CerastreamRpcError(code, message, dataCode, null),
				"att_mix",
			);

			expect(failure.class).toBe("engine_internal");
		});
	}

	test("an unmapped/opaque error falls to engine_internal + a logged warning, never throws", () => {
		const warnings: string[] = [];
		const failure = classifyStartFailure(
			"start-rpc",
			{ weird: true },
			"att_x",
			{
				warn: (m) => warnings.push(m),
			},
		);
		expect(failure.class).toBe("engine_internal");
		expect(failure.retriable).toBe(false);
		expect(warnings.length).toBe(1);
	});

	test("an engine RPC code outside the known table falls to engine_internal", () => {
		const failure = classifyStartFailure(
			"start-rpc",
			new CerastreamRpcError(-32099, "novel", "cerastream.future.code", null),
			"att_y",
		);
		expect(failure.class).toBe("engine_internal");
	});
});

describe("typed capture causes — the class carries a first-class discriminator", () => {
	function captureStartError(
		causes: ReadonlyArray<{ device: string; cause: string }>,
	): CerastreamRpcError {
		return new CerastreamRpcError(
			-32602,
			"invalid params: capture-source-unavailable",
			"cerastream.params.invalid",
			null,
			{ code: "cerastream.params.invalid", capture_causes: causes },
		);
	}

	// Retriability is keyed (class, phase) for every OTHER class, and no class is
	// retriable at start-rpc — so the cause is what decides here, and each row
	// asserts the verdict the operator's retry behaviour hangs on.
	const causes = [
		{ cause: "negotiation_failed", retriable: false },
		{ cause: "no_signal", retriable: false },
		{ cause: "device_busy", retriable: true },
		{ cause: "source-changed", retriable: true },
	] as const;

	for (const { cause, retriable } of causes) {
		test(`a start-rpc rejection carrying ${cause} maps to capture_source_unavailable (retriable=${retriable})`, () => {
			const failure = classifyStartFailure(
				"start-rpc",
				captureStartError([{ device: "/dev/video0", cause }]),
				"att_capture",
			);

			expect(failure).toMatchObject({
				phase: "start-rpc",
				class: "capture_source_unavailable",
				captureCause: cause,
				code: -32602,
				retriable,
			});
		});
	}

	test("device_busy retries at start-rpc while negotiation_failed does not", () => {
		const busy = classifyStartFailure(
			"start-rpc",
			captureStartError([{ device: "/dev/video0", cause: "device_busy" }]),
			"att_busy",
		);
		const negotiation = classifyStartFailure(
			"start-rpc",
			captureStartError([
				{ device: "/dev/video0", cause: "negotiation_failed" },
			]),
			"att_negotiation",
		);

		expect(shouldRetryStart(busy, { attempts: 1, elapsedMs: 100 })).toBe(true);
		expect(shouldRetryStart(negotiation, { attempts: 1, elapsedMs: 100 })).toBe(
			false,
		);
	});

	test("a camera change in prose alone cannot trigger a retry", () => {
		const failure = classifyStartFailure(
			"start-rpc",
			new CerastreamRpcError(
				-32602,
				"invalid params: source-changed: changed during Start",
				"cerastream.params.invalid",
				null,
			),
			"att_prose",
		);
		expect(failure).toMatchObject({ class: "start_invalid", retriable: false });
	});

	test("an empty cause list leaves the legacy start_invalid classification alone", () => {
		const failure = classifyStartFailure(
			"start-rpc",
			captureStartError([]),
			"att_empty",
		);

		expect(failure.class).toBe("start_invalid");
		expect(failure.captureCause).toBeUndefined();
	});

	// A cause this build does not know cannot be judged for retriability, so the
	// honest answer is the unchanged legacy classification — never a new class
	// with an unknown discriminator hanging off it.
	test("an unrecognized cause falls back to the legacy classification", () => {
		const failure = classifyStartFailure(
			"start-rpc",
			captureStartError([{ device: "/dev/video0", cause: "future_cause" }]),
			"att_future",
		);

		expect(failure.class).toBe("start_invalid");
		expect(failure.captureCause).toBeUndefined();
	});
});

describe("newAttemptId — unique, prefixed, boundary-generated", () => {
	test("is prefixed and unique across calls", () => {
		const a = newAttemptId();
		const b = newAttemptId();
		expect(a.startsWith("att_")).toBe(true);
		expect(a).not.toBe(b);
	});
});

describe("retry policy — bounded exponential backoff, retriable classes only", () => {
	test("backoff grows exponentially then caps", () => {
		const d0 = nextBackoffDelayMs(0);
		const d1 = nextBackoffDelayMs(1);
		const d2 = nextBackoffDelayMs(2);
		expect(d1).toBeGreaterThanOrEqual(d0);
		expect(d2).toBeGreaterThanOrEqual(d1);
		expect(nextBackoffDelayMs(50)).toBeLessThanOrEqual(
			nextBackoffDelayMs(51) + 1,
		);
	});

	test("a retriable connect failure retries within budget", () => {
		const failure = classifyStartFailure(
			"connect",
			new CerastreamConnectionError("down"),
			"att_r",
		);
		expect(shouldRetryStart(failure, { attempts: 1, elapsedMs: 1000 })).toBe(
			true,
		);
	});

	test("a non-retriable failure never retries", () => {
		const failure = classifyStartFailure(
			"start-rpc",
			new CerastreamRpcError(-32602, "bad", "cerastream.params.invalid", null),
			"att_r",
		);
		expect(shouldRetryStart(failure, { attempts: 1, elapsedMs: 100 })).toBe(
			false,
		);
	});

	test("a retriable failure stops once max attempts is exhausted", () => {
		const failure = classifyStartFailure(
			"connect",
			new CerastreamConnectionError("down"),
			"att_r",
		);
		expect(shouldRetryStart(failure, { attempts: 99, elapsedMs: 100 })).toBe(
			false,
		);
	});

	test("a retriable failure stops once the total time budget is exhausted", () => {
		const failure = classifyStartFailure(
			"connect",
			new CerastreamConnectionError("down"),
			"att_r",
		);
		expect(
			shouldRetryStart(failure, { attempts: 1, elapsedMs: 10_000_000 }),
		).toBe(false);
	});
});

describe("suppression window — sourced from existing signals", () => {
	test("no active window → do not suppress (a real failure surfaces)", () => {
		expect(
			shouldSuppressTransientFailure({
				softwareUpdateActive: false,
				engineRestartWindow: false,
				bootWindow: false,
				cancelledByStop: false,
			}),
		).toBe(false);
	});

	test("software-update active suppresses a transient failure", () => {
		expect(
			shouldSuppressTransientFailure({
				softwareUpdateActive: true,
				engineRestartWindow: false,
				bootWindow: false,
				cancelledByStop: false,
			}),
		).toBe(true);
	});

	test("known engine-restart window suppresses", () => {
		expect(
			shouldSuppressTransientFailure({
				softwareUpdateActive: false,
				engineRestartWindow: true,
				bootWindow: false,
				cancelledByStop: false,
			}),
		).toBe(true);
	});

	test("boot window suppresses", () => {
		expect(
			shouldSuppressTransientFailure({
				softwareUpdateActive: false,
				engineRestartWindow: false,
				bootWindow: true,
				cancelledByStop: false,
			}),
		).toBe(true);
	});

	test("cancelled-by-stop suppresses (the attempt notifies nothing)", () => {
		expect(
			shouldSuppressTransientFailure({
				softwareUpdateActive: false,
				engineRestartWindow: false,
				bootWindow: false,
				cancelledByStop: true,
			}),
		).toBe(true);
	});
});
