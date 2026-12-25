import type { CerastreamClient, EventParams } from "@ceraui/cerastream";

type EngineStatus = Extract<EventParams, { type: "status" }>;

/**
 * What an engine with `lifecycle-authority` says about itself right now, asked on this
 * connection. `undefined` when it does not say in time.
 */
export async function readEngineStatus(
	peer: CerastreamClient,
	withinMs: number,
): Promise<EngineStatus | undefined> {
	const snapshot = Promise.withResolvers<EngineStatus | undefined>();
	const subscription = await peer.subscribeEvents(
		{ topics: ["status"], snapshot: true, authority: true },
		(frame) => {
			if (frame.type === "status" && frame.snapshot === true)
				snapshot.resolve(frame);
		},
	);
	const timer = setTimeout(() => snapshot.resolve(undefined), withinMs);
	try {
		return await snapshot.promise;
	} finally {
		clearTimeout(timer);
		subscription.close();
	}
}
