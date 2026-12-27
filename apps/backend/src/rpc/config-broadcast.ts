/**
 * The one way a `config` broadcast leaves the device (GAP-2).
 *
 * The runtime config holds a cleared setting as absent, and the broadcast is
 * JSON, which drops an absent key: a `config` frame cannot say a key is gone,
 * and a client's merge keeps the old value. This remembers the keys clients
 * were sent and, after a broadcast that no longer carries one of them, sends
 * `config_clear` naming them, on the same sockets and after the `config` frame,
 * so a client never re-adds a cleared key from the same write. The `config`
 * frame itself is unchanged: old tabs and the cloud relay parse it as before,
 * and a client that predates `config_clear` ignores it. It is not relayed.
 *
 * Every config save is followed by a check here, so a write that cleared a key
 * clients hold is published even when its writer broadcasts nothing.
 */
import {
	type AudioInputSetting,
	CONFIG_CLEAR_EVENT,
} from "@ceraui/rpc/schemas";

import type { RuntimeConfig } from "../helpers/config-schemas.ts";
import { onConfigSave } from "../modules/config-save-listeners.ts";
import {
	excludedAudioInputs,
	pickerAudioInputs,
} from "../modules/streaming/audio-inputs.ts";
import { compositionRevision } from "../modules/streaming/composition-revision.ts";
import { broadcastMsg } from "./compat.ts";

let sent = new Set<string>();
const sentMixIds = new WeakMap<AudioInputSetting[], string[]>();

// A previously unresolved selector can acquire a picker key on hotplug.
// Existing tabs merge roster patches without fetching config again.
export function refreshMixIds(config: RuntimeConfig): void {
	const saved = config.audio_inputs;
	if (!saved) return;
	const previous = sentMixIds.get(saved);
	if (!previous) return;
	const current = pickerAudioInputs(saved);
	if (current?.some(({ id }, index) => previous[index] !== id)) {
		sentMixIds.set(
			saved,
			current.map(({ id }) => id),
		);
		broadcastConfig(config);
	}
}

export function configMessage(config: RuntimeConfig) {
	const saved = config.audio_inputs;
	const audio_inputs = pickerAudioInputs(saved);
	if (saved && audio_inputs && !sentMixIds.has(saved))
		sentMixIds.set(
			saved,
			audio_inputs.map(({ id }) => id),
		);
	return {
		...config,
		...(audio_inputs && { audio_inputs }),
		composition_revision: compositionRevision(config),
	};
}

function carried(config: object): Set<string> {
	return new Set(
		Object.entries(config)
			.filter(([, value]) => value !== undefined)
			.map(([key]) => key),
	);
}

/** A client was sent `config` outside a broadcast: its login snapshot. */
export function rememberConfigSent(config: object): void {
	for (const key of carried(config)) sent.add(key);
}

/** Broadcast `config`, then `config_clear` for every key it no longer carries. */
export function broadcastConfig(config: RuntimeConfig): void {
	const now = carried(config);
	const cleared = [...sent].filter((key) => !now.has(key));
	broadcastMsg("config", configMessage(config));
	if (cleared.length > 0) broadcastMsg(CONFIG_CLEAR_EVENT, { keys: cleared });
	sent = now;
	if (now.has("audio_inputs") || cleared.includes("audio_inputs"))
		broadcastMsg("status", { audio_mix_excluded: excludedAudioInputs(config) });
}

// After the writer's own synchronous broadcast, which leaves nothing to publish.
onConfigSave((config) => {
	queueMicrotask(() => {
		const now = carried(config);
		if ([...sent].some((key) => !now.has(key))) broadcastConfig(config);
	});
});
