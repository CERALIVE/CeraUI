/*
 * RPC error taxonomy — VALIDATION_ERROR vs INTERNAL_ERROR (Task 2).
 *
 * The WS adapter dispatches procedures with oRPC's `call()` outside an
 * RPCHandler pipeline, so every failure lands in one catch block. Before this
 * task that block emitted a single opaque `code: "INTERNAL_ERROR"` for every
 * failure — a Zod-rejected input was indistinguishable from a genuine engine
 * crash on the wire, so the frontend could only ever show one generic toast.
 *
 * This suite pins the classification the adapter now performs on the OUTBOUND
 * error envelope (the frame actually sent to the client, not just the log):
 *
 *   - INPUT validation failure  → code "VALIDATION_ERROR" + safe field paths
 *   - OUTPUT validation failure → code "VALIDATION_ERROR" + safe field paths
 *   - signed-out status request → code "UNAUTHORIZED"
 *   - plain thrown error        → code "INTERNAL_ERROR", no field paths
 *
 * The field paths ride an additive optional `fields` array; the existing
 * `{ message, code }` shape is untouched (additive-only). The outbound message
 * is scrubbed through `logRedact`, so a secret-shaped value can never leak to
 * the client via the error frame.
 */
import { describe, expect, test } from "bun:test";
import { ORPCError, os } from "@orpc/server";
import { z } from "zod";

import { handleORPCMessage, parseMessage } from "../rpc/adapter.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

const KNOWN_SECRET = "v4.public.shouldNeverSurface";

interface ResponseEnvelope {
	id?: string | number;
	result?: unknown;
	error?: { message: string; code: string; fields?: string[]; stage?: string };
}

/** Minimal Bun ServerWebSocket stand-in that records every frame sent. */
function fakeWs(): AppWebSocket & { __sent: string[] } {
	const sent: string[] = [];
	const ws = {
		remoteAddress: "203.0.113.7",
		data: {
			isAuthenticated: true,
			lastActive: Date.now(),
			senderId: "sender-7",
		},
		send: (payload: string) => {
			sent.push(payload);
			return payload.length;
		},
		__sent: sent,
	} satisfies Pick<AppWebSocket, "remoteAddress" | "data" | "send"> & {
		__sent: string[];
	};
	return ws as AppWebSocket & { __sent: string[] };
}

/** Pull the single response envelope the adapter sent to the client. */
function sentEnvelope(ws: { __sent: string[] }): ResponseEnvelope {
	expect(ws.__sent.length).toBe(1);
	return JSON.parse(ws.__sent[0] as string) as ResponseEnvelope;
}

// Tiny router with no auth gate: one procedure that fails INPUT validation, one
// that fails OUTPUT validation, and one whose handler throws a plain Error.
const base = os.$context<RPCContext>();
const testRouter = os.$context<RPCContext>().router({
	probe: os.router({
		inputFail: base
			.input(z.object({ count: z.number() }))
			.output(z.object({ ok: z.boolean() }))
			.handler(() => ({ ok: true })),
		outputFail: base
			.input(z.object({ note: z.string() }))
			.output(z.object({ count: z.number() }))
			.handler(
				() => ({ count: "not-a-number" }) as unknown as { count: number },
			),
		throwPlain: base
			.input(z.object({ note: z.string() }))
			.output(z.object({ ok: z.boolean() }))
			.handler(() => {
				throw new Error("engine exploded");
			}),
		throwStage: base
			.input(z.object({ stage: z.string() }))
			.handler(({ input }) => {
				throw new ORPCError("READ_FAILED", {
					message: "READ_FAILED",
					data: { stage: input.stage },
				});
			}),
	}),
});

const echo = base.handler(() => "own procedure reached");
const namespace: { own: { echo: typeof echo }; leaf: typeof echo } =
	Object.assign(Object.create({ inherited: echo }), {
		own: { echo },
		leaf: Object.assign(
			base.handler(() => "leaf reached"),
			{ echo },
		),
	});
const nestedRouter = { probe: namespace };

async function dispatchFrame(id: unknown, path: unknown) {
	const ws = fakeWs();
	const message = parseMessage(JSON.stringify({ id, path }), ws);
	if (message === null) throw new Error("Expected an RPC request");
	await handleORPCMessage(ws, message, nestedRouter);
	return sentEnvelope(ws);
}

describe("rpc adapter error taxonomy", () => {
	test("a string or finite-number request id is echoed; any other id is dropped", async () => {
		const unknown = ["probe", "doesNotExist"];
		expect((await dispatchFrame(0.25, unknown)).id).toBe(0.25);
		expect((await dispatchFrame("req-1", unknown)).id).toBe("req-1");
		for (const id of [{ toString: 1 }, ["x"], true, null]) {
			expect((await dispatchFrame(id, unknown)).id).toBeUndefined();
		}
	});

	test("signed-out status requests keep the authentication error code", async () => {
		const ws = fakeWs();
		ws.data.isAuthenticated = false;
		await handleORPCMessage(ws, {
			id: "status",
			path: ["status", "getStatus"],
		});
		expect(sentEnvelope(ws)).toEqual({
			id: "status",
			error: { code: "UNAUTHORIZED", message: "Authentication required" },
		});
	});

	test("INPUT validation failure → VALIDATION_ERROR + field path", async () => {
		const ws = fakeWs();
		await handleORPCMessage(
			ws,
			{
				id: "m1",
				path: ["probe", "inputFail"],
				input: { count: KNOWN_SECRET },
			},
			testRouter,
		);

		const envelope = sentEnvelope(ws);
		expect(envelope.id).toBe("m1");
		expect(envelope.error?.code).toBe("VALIDATION_ERROR");
		expect(envelope.error?.fields).toBeDefined();
		expect(envelope.error?.fields).toContain("count");
		// The secret-shaped input value must never reach the client.
		expect(ws.__sent[0]).not.toContain(KNOWN_SECRET);
	});

	test("OUTPUT validation failure → VALIDATION_ERROR + field path", async () => {
		const ws = fakeWs();
		await handleORPCMessage(
			ws,
			{ id: "m2", path: ["probe", "outputFail"], input: { note: "hi" } },
			testRouter,
		);

		const envelope = sentEnvelope(ws);
		expect(envelope.error?.code).toBe("VALIDATION_ERROR");
		expect(envelope.error?.fields).toContain("count");
	});

	test("plain thrown error → INTERNAL_ERROR, no field paths", async () => {
		const ws = fakeWs();
		await handleORPCMessage(
			ws,
			{ id: "m3", path: ["probe", "throwPlain"], input: { note: "hi" } },
			testRouter,
		);

		const envelope = sentEnvelope(ws);
		expect(envelope.error?.code).toBe("INTERNAL_ERROR");
		expect(envelope.error?.fields).toBeUndefined();
	});

	test.each([
		["collision", { stage: "collision" }],
		["journal_read", { stage: "journal_read" }],
		["internal", { stage: "internal" }],
		[KNOWN_SECRET, {}],
		["collision;rm", {}],
	])(
		"a refusal's data stage %s rides the envelope only as a closed bundle stage",
		async (stage, extra) => {
			const ws = fakeWs();
			await handleORPCMessage(
				ws,
				{ id: "m5", path: ["probe", "throwStage"], input: { stage } },
				testRouter,
			);
			// The message stays byte for byte what older clients match exactly.
			expect(sentEnvelope(ws)).toEqual({
				id: "m5",
				error: { message: "READ_FAILED", code: "INTERNAL_ERROR", ...extra },
			});
		},
	);

	test("unknown procedure path → INTERNAL_ERROR, no field paths", async () => {
		const ws = fakeWs();
		await handleORPCMessage(
			ws,
			{ id: "m4", path: ["probe", "doesNotExist"], input: {} },
			testRouter,
		);

		const envelope = sentEnvelope(ws);
		expect(envelope.error?.code).toBe("INTERNAL_ERROR");
		expect(envelope.error?.fields).toBeUndefined();
	});

	test("inherited names and namespaces are unknown procedures, not engine errors", async () => {
		for (const path of [
			["constructor"],
			["__proto__"],
			["toString"],
			["probe"],
			["probe", "constructor"],
			["probe", "hasOwnProperty"],
			["probe", "inputFail", "handler"],
		]) {
			const ws = fakeWs();
			await handleORPCMessage(ws, { id: "m5", path, input: {} }, testRouter);

			const envelope = sentEnvelope(ws);
			expect(envelope.error?.message).toBe(
				`Unknown procedure path: ${path.join(".")}`,
			);
		}
	});

	test.each([
		{ name: "non-array path", path: "probe.own.echo" },
		{ name: "empty path", path: [] },
		{ name: "numeric segment", path: ["probe", 0] },
		{ name: "non-coercible JSON segment", path: ["probe", { toString: 1 }] },
	])(
		"$name gets one correlated error with a fixed label",
		async ({ name, path }) => {
			expect(await dispatchFrame(name, path)).toEqual({
				id: name,
				error: {
					message: "Unknown procedure path: <invalid path>",
					code: "INTERNAL_ERROR",
				},
			});
		},
	);

	test.each([
		["inherited procedure", ["probe", "inherited"]],
		["procedure beyond a leaf", ["probe", "leaf", "echo"]],
	])("%s is not a routable leaf", async (id, path) => {
		expect(await dispatchFrame(id, path)).toEqual({
			id,
			error: {
				message: `Unknown procedure path: ${path.join(".")}`,
				code: "INTERNAL_ERROR",
			},
		});
	});

	test("an own nested procedure returns one correlated result", async () => {
		expect(await dispatchFrame("nested", ["probe", "own", "echo"])).toEqual({
			id: "nested",
			result: "own procedure reached",
		});
	});
});
