import {
	type CerastreamClient,
	CerastreamRpcError,
	STATUS_SNAPSHOT_FEATURE,
	startAttemptIdSchema,
} from "@ceralive/cerastream";
import {
	type AuthorityIo,
	type LegacyStopProof,
	StopPeerReplaced,
	StreamStopQuarantined,
	StreamStopUnconfirmed,
} from "./authority-stop.ts";
import { RETIREMENT_OBSERVER_LIMIT_MS } from "./stop-retirement-state.ts";

export function retiringAttempt(error: unknown): string | undefined {
	if (
		!(error instanceof CerastreamRpcError) ||
		error.dataCode !== "cerastream.state.stop_retiring" ||
		typeof error.data !== "object" ||
		error.data === null ||
		!("attempt_id" in error.data)
	)
		return undefined;
	const attempt = startAttemptIdSchema.safeParse(error.data.attempt_id);
	return attempt.success ? attempt.data : undefined;
}

/** The attempt owns this observation, not the socket that returned it. */
export async function observeLegacyRetirement(
	io: AuthorityIo,
	proof: LegacyStopProof,
	initial?: CerastreamClient,
): Promise<void> {
	const terminal = Promise.withResolvers<void>();
	let client = initial;
	let done = false;
	let connectionRetry: ReturnType<AuthorityIo["schedule"]> | undefined;
	const deadline = io.schedule(() => {
		terminal.reject(new StreamStopUnconfirmed("retirement_unconfirmed"));
	}, RETIREMENT_OBSERVER_LIMIT_MS);
	const close = (peer: CerastreamClient | undefined) => {
		void peer?.close().catch(() => undefined);
	};
	const reconnect = () => {
		if (done || connectionRetry !== undefined) return;
		close(client);
		client = undefined;
		connectionRetry = io.schedule(() => {
			connectionRetry = undefined;
			void open();
		}, 1_000);
	};
	const open = async () => {
		try {
			const next = client ?? (await io.connect());
			if (done) return close(next);
			client = next;
			if (next.hello.instance_id !== proof.instance)
				throw new StopPeerReplaced();
			const capabilities = await next.getCapabilities();
			if (done || client !== next) return;
			const subscription = await next.subscribeEvents(
				{
					topics: ["status"],
					...(capabilities.features?.includes(STATUS_SNAPSHOT_FEATURE) && {
						snapshot: true,
					}),
				},
				(event) => {
					if (done || next !== client || event.type !== "status") return;
					if (event.stop_settlement?.attempt_id !== proof.attempt) return;
					if (event.stop_settlement.outcome === "quarantined")
						terminal.reject(new StreamStopQuarantined());
					else if (event.state === "idle" && !event.streaming)
						terminal.resolve();
				},
				{
					onDisconnect: () => {
						if (next === client) reconnect();
					},
				},
			);
			if (done || client !== next) subscription.close();
		} catch (error) {
			if (error instanceof StopPeerReplaced) terminal.reject(error);
			else reconnect();
		}
	};
	void open();
	try {
		await terminal.promise;
	} finally {
		done = true;
		io.cancel(deadline);
		if (connectionRetry !== undefined) io.cancel(connectionRetry);
		close(client);
	}
}
