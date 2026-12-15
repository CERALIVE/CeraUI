/**
 * wifi-adapter-modes — the per-adapter station/hotspot/hybrid offering.
 *
 * This is a PULL (`rpc.wifi.getAdapterModes`), not a field on the `wifi`
 * broadcast, so it needs a slot of its own. It is deliberately NOT owned by
 * `subscriptions.svelte.ts`: that module is the sole `rpcClient.onMessage`
 * consumer, and nothing here reads the socket.
 *
 * The map is a CACHE of the device's own answer, never a local derivation. A
 * mode or hotspot signal invalidates the affected choice independently of
 * operation settlement. Only a new getAdapterModes answer can restore it.
 *
 * `undefined` before the first answer is load-bearing: it is "we have not asked
 * yet", which a consumer must render as the adapter's own legacy truth rather
 * than as an empty offering.
 */

import type {
	WifiAdapterModeEntry,
	WifiAdapterModeStatus,
	WifiMessage,
	WifiStatus,
} from "@ceraui/rpc/schemas";

import { rpc } from "./client";
import { getLinkEpoch } from "./session-epoch.svelte";

let adapterModes = $state<WifiAdapterModeStatus | undefined>(undefined);
let inFlight: Promise<void> | undefined;
let queued = false;

type ModeSignal =
	| { wifi: Pick<WifiMessage, "adapter_mode" | "hotspot"> }
	| { status: WifiStatus; previous: WifiStatus | undefined }
	| { device: string }
	| { expired: string }
	| "reconnected";

/** A signal can make a choice stale without identifying anyone's operation. */
export function observeWifiModes(signal: ModeSignal): void {
	if (signal === "reconnected") {
		if (!adapterModes && !inFlight) return;
		adapterModes = undefined;
	} else if ("status" in signal) {
		const { previous, status } = signal;
		if (!previous) return;
		let changed = false;
		for (const [id, row] of Object.entries(status)) {
			const old = previous[id];
			if (
				old &&
				old.incarnation === row.incarnation &&
				old.mode === row.mode &&
				old.observed_mode === row.observed_mode &&
				old.transition === row.transition &&
				old.leaving === row.leaving &&
				Boolean(old.hotspot) === Boolean(row.hotspot)
			)
				continue;
			delete adapterModes?.[id];
			changed = true;
		}
		if (!changed) return;
	} else if ("wifi" in signal) {
		const { adapter_mode, hotspot } = signal.wifi;
		if (!adapter_mode && !hotspot) return;
		for (const event of [
			adapter_mode,
			hotspot?.start,
			hotspot?.stop,
			hotspot?.config,
		])
			if (event?.device !== undefined) delete adapterModes?.[event.device];
	} else {
		const id =
			"device" in signal
				? signal.device
				: /^(?:wifi-mode:request:)?(?:wifi-mode|hotspot|hotspot-config):([^:]+)/.exec(
						signal.expired,
					)?.[1];
		if (id === undefined) return;
		delete adapterModes?.[id];
	}
	void refreshWifiAdapterModes(true);
}

// Observe the raw reply before any caller waits for a later frame or retries.
function observeReply<T>(device: string, reply: Promise<T>): Promise<T> {
	const link = getLinkEpoch();
	const invalidate = () => {
		if (link === getLinkEpoch()) observeWifiModes({ device });
	};
	void reply.then(invalidate, invalidate);
	return reply;
}

export const wifiModeRpc: Pick<
	typeof rpc.wifi,
	| "setAdapterMode"
	| "hotspotStart"
	| "hotspotStop"
	| "hotspotConfigure"
	| "hotspotPrepare"
> = {
	setAdapterMode: (input) =>
		observeReply(input.device, rpc.wifi.setAdapterMode(input)),
	hotspotStart: (input) =>
		observeReply(input.device, rpc.wifi.hotspotStart(input)),
	hotspotStop: (input) =>
		observeReply(input.device, rpc.wifi.hotspotStop(input)),
	hotspotConfigure: (input) =>
		observeReply(input.device, rpc.wifi.hotspotConfigure(input)),
	hotspotPrepare: (input) =>
		observeReply(input.device, rpc.wifi.hotspotPrepare(input)),
};

export function getWifiAdapterModes(): WifiAdapterModeStatus | undefined {
	return adapterModes;
}

export function getWifiAdapterModeEntry(
	device: string,
): WifiAdapterModeEntry | undefined {
	return adapterModes?.[device];
}

/**
 * Mounts share a pull. Signals share a queued read, but supersede one already
 * sent: a slow pre-change read must neither delay nor overwrite a fresh one.
 */
export function refreshWifiAdapterModes(invalidate = false): Promise<void> {
	if (inFlight && (queued || !invalidate)) return inFlight;
	queued = true;
	const pull: Promise<void> = Promise.resolve().then(async () => {
		// Include reply handlers queued alongside a synchronous broadcast.
		await Promise.resolve();
		if (inFlight !== pull) return;
		queued = false;
		try {
			const modes = await rpc.wifi.getAdapterModes();
			if (inFlight === pull) adapterModes = modes;
		} catch {
			// A failed read cannot reinstate a stale choice.
		}
		if (inFlight === pull) inFlight = undefined;
	});
	inFlight = pull;
	return pull;
}

/** Test/reset seam — also called from `resetState()` on a session teardown. */
export function resetWifiAdapterModes(): void {
	adapterModes = undefined;
	inFlight = undefined;
}

/** Test seam: seed the slot without a socket. */
export function setWifiAdapterModesForTest(
	modes: WifiAdapterModeStatus | undefined,
): void {
	adapterModes = modes;
}
