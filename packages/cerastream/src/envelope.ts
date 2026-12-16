import { z } from 'zod';
import { PROTOCOL_VERSION } from './constants.js';
import { stopCauseSchema, streamEndSchema } from './events.js';
import { startAttemptIdSchema } from './start-attempt.js';

// JSON-RPC 2.0 envelope, newline-delimited over the control UDS (ADR-0002 §2,
// schema.md "Envelope"). The JSON shape on the wire is the contract — not any
// Rust serde type.

export const jsonrpcVersion = z.literal('2.0');
export const requestId = z.union([z.number().int(), z.string()]);
export type RequestId = z.infer<typeof requestId>;

// ---- request: client → server ----
export const rpcRequestSchema = z.object({
	jsonrpc: jsonrpcVersion,
	id: requestId,
	method: z.string(),
	params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof rpcRequestSchema>;

// ---- success response: server → client ----
export const rpcResponseSchema = z.object({
	jsonrpc: jsonrpcVersion,
	id: requestId,
	result: z.unknown(),
});
export type RpcResponse = z.infer<typeof rpcResponseSchema>;

// ---- error response: server → client ----
export const rpcErrorSchema = z.object({
	jsonrpc: jsonrpcVersion,
	id: requestId.nullable(),
	error: z.object({
		code: z.number().int(), // JSON-RPC numeric (see errors.ts RPC_ERROR_NUMERIC)
		message: z.string(),
		// stable string code under data.code (errors.ts rpcErrorCodeSchema)
		data: z.object({ code: z.string() }).passthrough().optional(),
	}),
});
export type RpcError = z.infer<typeof rpcErrorSchema>;

// ---- event: server → client, no id ----
export const rpcEventSchema = z.object({
	jsonrpc: jsonrpcVersion,
	method: z.literal('event'),
	params: z
		.object({
			type: z.string(), // event type (see events.ts)
			seq: z.number().int().nonnegative(), // per-type monotonic counter
		})
		.passthrough(),
});
export type RpcEvent = z.infer<typeof rpcEventSchema>;

// ---- handshake: hello (mandatory first call, ADR-0002 §4) ----
export const helloParamsSchema = z.object({
	protocol: z.literal(PROTOCOL_VERSION),
	client: z.string(), // e.g. "ceraui-backend/2026.6.0"
});
export type HelloParams = z.infer<typeof helloParamsSchema>;

/** Evidence from a dead engine process, not the current lifecycle. */
export const previousStreamSchema = z.strictObject({
	instance_id: z.uuidv4(),
	stream_id: startAttemptIdSchema,
	cause: stopCauseSchema,
	end: z.strictObject(streamEndSchema.pick({ outcome: true, live_ms: true }).shape).optional(),
});
export type PreviousStream = z.infer<typeof previousStreamSchema>;

export const helloResultSchema = z.object({
	protocol: z.literal(PROTOCOL_VERSION),
	schema_version: z.string(), // @ceralive/cerastream semver
	engine_version: z.string(), // cerastream CalVer build
	instance_id: z.uuidv4().optional(),
	previous_stream: previousStreamSchema.optional().catch(undefined),
});
export type HelloResult = z.infer<typeof helloResultSchema>;
