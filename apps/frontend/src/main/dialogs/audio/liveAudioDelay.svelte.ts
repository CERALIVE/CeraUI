import { m } from "@ceraui/i18n/svelte";
import {
	type ConfigMessage,
	RELOAD_AUDIO_DELAY_ERRORS,
} from "@ceraui/rpc/schemas";
import { rpc } from "$lib/rpc";
import {
	getLinkEpoch,
	getStreamSessionEpoch,
} from "$lib/rpc/session-epoch.svelte";
import { getIsStreaming, getStatus } from "$lib/rpc/subscriptions.svelte";
import { captureStreamingEdit } from "$lib/streaming/compositionWrites.svelte";
import { AUDIO_SOURCE_NO_AUDIO } from "$lib/streaming/sourceSummary";

type LiveDelayFeedback =
	| "applied"
	| "failed"
	| "nextStart"
	| "nextStartOnlyHint"
	| "saveFailed"
	| "unknown"
	| "savedNextStart"
	| "nextStartSaveFailed";

export interface LiveAudioDelayDialog {
	readonly open: boolean;
	readonly liveReady: boolean;
	readonly hosted: boolean;
	readonly config: ConfigMessage | undefined;
}

export interface LiveAudioDelay {
	readonly streaming: boolean;
	readonly enabled: boolean;
	/** Save and the slider stay locked: a request is in flight, or this live viewing lost its owner. */
	readonly locked: boolean;
	readonly pending: boolean;
	/** The delay to show while streaming; `undefined` when the idle draft applies. */
	readonly value: number | undefined;
	readonly primaryLabel: string | undefined;
	readonly hint: string | undefined;
	readonly status: string | undefined;
	readonly error: string | undefined;
	sourceLabel(activeAudioSource: string | undefined): string | undefined;
	hidesSource(activeAudioSource: string | undefined): boolean;
	onOpen(): void;
	edit(value: number): void;
	save(): Promise<void>;
}

/** Live Apply and next-Start delay saves on the device. Create during component init. */
export function createLiveAudioDelay(
	dialog: LiveAudioDelayDialog,
): LiveAudioDelay {
	let openedLive = $state(false);
	let owner = $state<{ link: number; session: number }>();
	let draft = $state<number>();
	let receipt = $state<number>();
	let pending = $state(false);
	let feedback = $state<LiveDelayFeedback>();

	const streaming = $derived(getIsStreaming());
	const enabled = $derived(
		openedLive &&
			dialog.liveReady &&
			streaming &&
			!dialog.hosted &&
			dialog.config !== undefined &&
			owner?.link === getLinkEpoch() &&
			owner?.session === getStreamSessionEpoch(),
	);
	const audioOff = $derived(getStatus()?.audio_off_active);
	const nextStartOnly = $derived(
		enabled && (audioOff !== false || getStatus(true)?.stop_authority !== true),
	);
	const savedDelay = $derived(dialog.config?.delay ?? 0);
	const value = $derived(draft ?? receipt ?? savedDelay);

	// The receipt covers the interval before the subscription catches up. A later
	// config delivery wins, including an edit from another tab.
	$effect(() => {
		savedDelay;
		receipt = undefined;
	});

	// The latest mode chooses the next action, not the outcome of the last one.
	const status = $derived(
		feedback === "savedNextStart" || feedback === "applied"
			? m[`settings.audioDelayLive.${feedback}`]()
			: undefined,
	);
	const error = $derived.by(() => {
		switch (feedback) {
			case "applied":
			case "savedNextStart":
			case undefined:
				return undefined;
			case "nextStartSaveFailed":
				return m["notifications.saveFailed"]();
			case "unknown":
			case "failed":
			case "nextStart":
			case "nextStartOnlyHint":
			case "saveFailed":
				return m[`settings.audioDelayLive.${feedback}`]();
		}
	});

	async function save(): Promise<void> {
		if (!enabled) return;
		const notStopped = captureStreamingEdit();
		const saveOwner = owner;
		const current = () =>
			dialog.open && enabled && owner === saveOwner && notStopped();
		pending = true;
		feedback = undefined;
		try {
			if (nextStartOnly) {
				const result = await rpc.streaming.setConfig({ delay: value });
				if (!current()) return;
				const saved = result.success ? result.applied?.delay : undefined;
				receipt = saved;
				feedback =
					saved === undefined ? "nextStartSaveFailed" : "savedNextStart";
				return;
			}
			const result = await rpc.streaming.reloadAudioDelay({
				delay_ms: value,
				confirm_persisted: true,
			});
			if (!current()) return;
			if (
				result.success &&
				result.applied_and_saved === true &&
				result.delay_ms !== undefined
			) {
				receipt = result.delay_ms;
				feedback = "applied";
			} else if (result.success) {
				receipt = undefined;
				feedback = "unknown";
			} else {
				receipt = undefined;
				switch (result.error) {
					case RELOAD_AUDIO_DELAY_ERRORS.NEGATIVE_NEXT_START_ONLY:
						feedback = "nextStart";
						break;
					case RELOAD_AUDIO_DELAY_ERRORS.LIVE_NEXT_START_ONLY:
						feedback = "nextStartOnlyHint";
						break;
					case RELOAD_AUDIO_DELAY_ERRORS.SAVE_FAILED:
						feedback = "saveFailed";
						break;
					case RELOAD_AUDIO_DELAY_ERRORS.RELOAD_FAILED:
					case undefined:
						feedback = "failed";
						break;
				}
			}
		} catch {
			if (!current()) return;
			// The connection may have dropped after the device wrote the config.
			receipt = undefined;
			feedback = "unknown";
		} finally {
			if (owner === saveOwner) draft = undefined;
			pending = false;
		}
	}

	return {
		get streaming() {
			return streaming;
		},
		get enabled() {
			return enabled;
		},
		get locked() {
			return pending || ((openedLive || streaming) && !enabled);
		},
		get pending() {
			return pending;
		},
		get value() {
			return streaming && !dialog.hosted ? value : undefined;
		},
		get primaryLabel() {
			if (nextStartOnly) return m["settings.audioDelayLive.saveNextStart"]();
			return enabled ? m["settings.audioDelayLive.apply"]() : undefined;
		},
		get hint() {
			if (nextStartOnly)
				return m["settings.audioDelayLive.nextStartOnlyHint"]();
			return enabled ? m["settings.audioDelayLive.hint"]() : undefined;
		},
		get status() {
			return status;
		},
		get error() {
			return error;
		},
		sourceLabel(activeAudioSource) {
			if (!enabled) return undefined;
			if (audioOff === true) return m["audio.sources.noAudio"]();
			if (audioOff === undefined || activeAudioSource === AUDIO_SOURCE_NO_AUDIO)
				return m["settings.audioDelayLive.unconfirmedSource"]();
			return undefined;
		},
		hidesSource(activeAudioSource) {
			return (
				nextStartOnly ||
				(enabled && activeAudioSource === AUDIO_SOURCE_NO_AUDIO)
			);
		},
		onOpen() {
			openedLive = streaming && !dialog.hosted;
			owner = { link: getLinkEpoch(), session: getStreamSessionEpoch() };
			draft = undefined;
			receipt = undefined;
			feedback = undefined;
		},
		edit(next) {
			feedback = undefined;
			draft = next;
		},
		save,
	};
}
