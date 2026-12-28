/**
 * Relay Procedures
 *
 * `validate` checks for a receiver response WITHOUT starting a
 * stream. It walks ordered stages and returns the first failure so the UI can
 * point the operator at the exact problem:
 *
 *   input    → address/port shape
 *   protocol → a working transport adapter exists for the protocol
 *   endpoint → the transport adapter accepts the config (golden srtla rules)
 *   dns      → the host resolves to an IP
 *   probe    → the resolved IP:port is actually reachable (UDP probe)
 *
 * The endpoint stage reuses the Task 7 transport adapter so validation stays in
 * lock-step with the live resolver. The two-phase design is: stages 1-4 vet the
 * config/DNS statically, then the `probe` stage does a single timeout-bounded,
 * post-connection UDP reachability check against the resolved `addr:port` (see
 * `transport/validate.ts`) — never a full SRT/SRTLA session.
 */

import { lookup } from "node:dns/promises";

import {
	type RelayValidateOutput,
	relayValidateInputSchema,
	relayValidateOutputSchema,
} from "@ceraui/rpc/schemas";
import { os } from "@orpc/server";
import { validatePortNo } from "../../helpers/number.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { resolveMockRelayValidate } from "../../mocks/providers/relay-validate.ts";
import {
	INVALID_ADDRESS,
	manualAddress,
} from "../../modules/streaming/transport/manual-address.ts";
import { getAdapter } from "../../modules/streaming/transport/registry.ts";
import {
	NotImplementedError,
	UnknownProtocolError,
} from "../../modules/streaming/transport/types.ts";
import { probeReachability } from "../../modules/streaming/transport/validate.ts";
import { authMiddleware } from "../middleware/auth.middleware.ts";
import type { RPCContext } from "../types.ts";

const baseProcedure = os.$context<RPCContext>();
const authedProcedure = baseProcedure.use(authMiddleware);

function fail(
	stage: RelayValidateOutput["stage"],
	reason: string,
): RelayValidateOutput {
	return { valid: false, stage, reason };
}

export const relayValidateProcedure = authedProcedure
	.input(relayValidateInputSchema)
	.output(relayValidateOutputSchema)
	.handler(async ({ input }): Promise<RelayValidateOutput> => {
		const addr = manualAddress(input.addr);
		if (!addr)
			return fail(
				"input",
				input.addr.trim() ? INVALID_ADDRESS : "Address is required",
			);
		if (!validatePortNo(input.port))
			return fail("input", "Port must be between 1 and 65535");

		const protocol = input.protocol ?? "srtla";
		let adapter: ReturnType<typeof getAdapter>;
		try {
			adapter = getAdapter(protocol);
		} catch (error) {
			if (error instanceof UnknownProtocolError)
				return fail("protocol", error.message);
			throw error;
		}

		try {
			adapter.validate({
				srtla_addr: addr,
				srtla_port: input.port,
				srt_streamid: input.streamid ?? "",
			});
		} catch (error) {
			const stage =
				error instanceof NotImplementedError ? "protocol" : "endpoint";
			return fail(
				stage,
				error instanceof Error ? error.message : "Invalid endpoint",
			);
		}

		// Test-infra seam (NOT egress): mock mode stubs ONLY the dns+probe network
		// stages below; input/protocol/endpoint above always run. Production
		// (shouldUseMocks() === false) takes the real network path, untouched.
		if (shouldUseMocks()) return resolveMockRelayValidate();

		let resolvedIp: string;
		try {
			resolvedIp = (await lookup(addr)).address;
		} catch {
			return fail("dns", "Cannot resolve host");
		}

		// Post-connection reachability probe (rationale in transport/validate.ts).
		const probe = await probeReachability(resolvedIp, input.port);
		if (!probe.reachable) return fail("probe", probe.reason);

		return { valid: true, stage: "probe" };
	});
