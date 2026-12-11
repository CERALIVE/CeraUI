import type {
	CerastreamClient,
	ReloadConfigResult,
} from "@ceralive/cerastream";
import { ENGINE_STATE_RECONCILE_TIMEOUT } from "../../helpers/timing-constants.ts";

type ScopedDelay = {
	readonly streamId: string;
	readonly delayMs: number;
};

/** Use a fresh socket: an existing subscription may have pinned ordinary status. */
export async function reloadAfterPlaybackProof(
	client: CerastreamClient,
	{ streamId, delayMs }: ScopedDelay,
	current: () => boolean,
): Promise<ReloadConfigResult | undefined> {
	const received = Promise.withResolvers<void>();
	let sampled = false;
	let playing = false;
	const withdraw = () => {
		sampled = true;
		playing = false;
		received.resolve();
	};
	const subscription = await client.subscribeEvents(
		{ topics: ["status"], snapshot: true, authority: true },
		(event) => {
			if (event.type !== "status") return;
			// A later lifecycle edge can revoke the cut, but cannot prove playback.
			if (sampled) {
				withdraw();
				return;
			}
			if (event.snapshot !== true) return;
			sampled = true;
			playing =
				event.stream_id === streamId &&
				event.vacant === false &&
				event.state === "streaming" &&
				event.streaming &&
				event.stop_cause === undefined &&
				event.capture_transition_active === false &&
				event.active_encode?.pipeline_playing === true;
			received.resolve();
		},
		{ onDisconnect: withdraw },
	);
	const timer = setTimeout(withdraw, ENGINE_STATE_RECONCILE_TIMEOUT);
	try {
		await received.promise;
		clearTimeout(timer);
		if (!playing || !current()) return undefined;
		const reply = await client.reloadConfig({
			live_only: true,
			stream_id: streamId,
			audio: { delay_ms_signed: delayMs },
		});
		return playing && current() ? reply : undefined;
	} finally {
		clearTimeout(timer);
		subscription.close();
	}
}
